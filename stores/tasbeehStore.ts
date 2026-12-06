import * as TasbeehService from "@/services/tasbeehService";
import * as TasbeehEventSync from "@/services/tasbeehEventSync";
import { recordTasbeehDebug } from "@/services/tasbeehDebug";
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { create } from "zustand";

interface DailyRecord {
  date: string;
  count: number;
  target: number;
  sessions?: TasbeehService.SessionRecord[];
}

interface ProgressStats {
  lifetimeTotal: number;
  currentStreak: number;
  longestStreak: number;
  averagePerDay: number;
  bestDay: number;
  todayCount: number;
  todayTarget: number;
  todaySessions: number;
  todaySessionTotal: number;
  weeklyTotal: number;
  monthlyTotal: number;
  estimatedFinishDate: string;
  estimatedFinishDistance: string;
  dailyHistory: DailyRecord[];
}

interface PlannerData {
  lifetimeTotal: number;
  totalGoal: number;
  dailyTarget: number;
}

interface TasbeehState {
  count: number;
  target: number;
  lifetimeTotal: number;
  streak: number;
  loading: boolean;
  syncing: boolean;
  initialized: boolean;
  initializedUserId?: string;
  lastSyncTime: number;
  
  // Progress data
  progressStats: ProgressStats | null;
  progressLoading: boolean;
  progressInitialized: boolean;
  
  // Planner data
  plannerData: PlannerData | null;
  plannerLoading: boolean;
  plannerInitialized: boolean;

  // Authenticated community total
  globalRecitations: number | null;
  globalRecitationsLoading: boolean;
}

interface TasbeehActions {
  loadData: (userId?: string) => Promise<void>;
  refreshData: (userId?: string) => Promise<void>;
  increment: (
    amount: number,
    userId?: string,
    sessionRecord?: TasbeehService.SessionRecord
  ) => Promise<void>;
  saveData: (
    newData: Partial<Pick<TasbeehState, "count" | "target" | "lifetimeTotal" | "streak">>,
    userId?: string,
    sessionRecord?: TasbeehService.SessionRecord
  ) => Promise<void>;
  reload: (userId?: string) => Promise<void>;
  retryPendingSync: (userId?: string) => Promise<void>;
  reset: () => void;
  
  // Progress actions
  loadProgressData: (userId?: string) => Promise<void>;
  refreshProgressData: (userId?: string) => Promise<void>;
  
  // Planner actions
  loadPlannerData: (userId?: string) => Promise<void>;
  refreshPlannerData: (userId?: string) => Promise<void>;
  updateDailyTarget: (newTarget: number, userId?: string) => Promise<void>;
  updateTotalGoal: (newGoal: number, userId?: string) => Promise<void>;
  setGlobalRecitations: (total: number | null) => void;
}

const LAST_ACTIVE_DATE_KEY = "tasbeeh_last_active_date";
const DAILY_HISTORY_KEY = "tasbeeh_daily_history";
const PENDING_SYNC_KEY = "tasbeeh_pending_sync";
const TOTAL_GOAL_KEY = "tasbeeh_total_goal";

function getTodayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
}

function getElapsedDaysInCurrentMonth(): number {
  return new Date().getDate();
}

function getMonthStartKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

const DEFAULT_TOTAL_GOAL = 10_000_000;
const DEFAULT_PLANNER_DAILY_TARGET = 1000;

function formatTimeFromNow(totalDays: number): string {
  if (totalDays <= 0) return "today";

  const years = Math.floor(totalDays / 365);
  const months = Math.floor((totalDays % 365) / 30);

  if (years <= 0) {
    return months > 0
      ? `${months}mo`
      : `${totalDays}d`;
  }

  if (months <= 0) {
    return `${years}yr`;
  }

  return `${years}yr ${months}mo`;
}

const initialState: TasbeehState = {
  count: 0,
  target: 100,
  lifetimeTotal: 0,
  streak: 0,
  loading: false,
  syncing: false,
  initialized: false,
  initializedUserId: undefined,
  lastSyncTime: 0,
  
  progressStats: null,
  progressLoading: false,
  progressInitialized: false,
  
  plannerData: null,
  plannerLoading: false,
  plannerInitialized: false,
  globalRecitations: null,
  globalRecitationsLoading: false,
};

let saveQueue = Promise.resolve();
let lastQueueReloadAt = 0;
const QUEUE_RELOAD_THROTTLE_MS = 10_000;

async function isNetworkAvailable(): Promise<boolean> {
  const state = await NetInfo.fetch();
  return state.isConnected === true && state.isInternetReachable !== false;
}

export const useTasbeehStore = create<TasbeehState & TasbeehActions>((set, get) => ({
  ...initialState,

  loadData: async (userId?: string) => {
    const state = get();
    void recordTasbeehDebug("loadData:start", {
      userId: userId ?? null,
      state: { count: state.count, lifetimeTotal: state.lifetimeTotal, streak: state.streak },
    });

    // Prevent duplicate/in-flight loads.
    if (state.loading) {
      return;
    }

    // If this user's data is already initialized, don't reload.
    if (state.initialized && state.initializedUserId === userId) {
      return;
    }

    try {
      set({ loading: true });

      if (!userId) {
        void recordTasbeehDebug("loadData:local-user", {});
        await loadFromAsyncStorage(set);
        return;
      }

      if (!(await isNetworkAvailable())) {
        void recordTasbeehDebug("loadData:offline", { userId });
        await loadFromAsyncStorage(set, userId);
        return;
      }

      // If increments are still queued from an offline session, don't let the fresh
      // server read overwrite local totals; restore the local checkpoint and flush
      // queued events instead (Model B items 7-8).
    if (await TasbeehEventSync.hasPendingEvents()) {
        void recordTasbeehDebug("loadData:pending-events", {
          state: { count: get().count, lifetimeTotal: get().lifetimeTotal, streak: get().streak },
        });
        await loadFromAsyncStorage(set, userId);
        void TasbeehEventSync.flushPendingEventQueue();
        return;
      }

      const [goal, todayProgress] = await Promise.all([
        TasbeehService.getUserGoal(userId),
        TasbeehService.getTodayProgress(userId),
      ]);

      if (!goal && !todayProgress) {
        await TasbeehService.syncFromLocalStorage(userId);
      }

      const [resolvedGoal, resolvedTodayProgress, calculatedStreak] = await Promise.all([
        goal || TasbeehService.getUserGoal(userId),
        todayProgress || TasbeehService.getTodayProgress(userId),
        TasbeehService.calculateStreak(userId),
      ]);

      const currentState = get();
      const lastActiveDate = await AsyncStorage.getItem(LAST_ACTIVE_DATE_KEY);
      const hasLocalCountForToday = lastActiveDate === getTodayKey();
      // A load can finish after local increments have already been applied.
      // Never replace a newer local total with an older server snapshot.
      const appwriteLifetime = Math.max(
        resolvedGoal?.lifetimeTotal ?? currentState.lifetimeTotal,
        currentState.lifetimeTotal
      );
      const appwriteStreak = Math.max(calculatedStreak.currentStreak, currentState.streak);
      const appwriteCount = Math.max(
        resolvedTodayProgress?.count ?? 0,
        hasLocalCountForToday ? currentState.count : 0
      );
      const appwriteTarget = resolvedGoal?.dailyTarget ?? get().target;
      void recordTasbeehDebug("loadData:server-result", {
        goal: resolvedGoal ? { lifetimeTotal: resolvedGoal.lifetimeTotal, currentStreak: resolvedGoal.currentStreak } : null,
        todayProgress: resolvedTodayProgress ? { count: resolvedTodayProgress.count } : null,
        calculatedStreak,
        applied: { count: appwriteCount, lifetimeTotal: appwriteLifetime, streak: appwriteStreak },
      });

      set({
        count: appwriteCount,
        target: appwriteTarget,
        lifetimeTotal: appwriteLifetime,
        streak: appwriteStreak,
        loading: false,
        syncing: false,
        initialized: true,
        initializedUserId: userId,
      });

      // Persist to AsyncStorage so offline fallback has data
      const todayKey = getTodayKey();
      const existingHistory = await readDailyHistory();
      const todayIdx = existingHistory.findIndex((r) => r.date === todayKey);
      const todayRecord: DailyRecord = {
        date: todayKey,
        count: appwriteCount,
        target: appwriteTarget,
      };
      if (todayIdx >= 0) {
        existingHistory[todayIdx] = {
          ...existingHistory[todayIdx],
          count: appwriteCount,
          target: appwriteTarget,
        };
      } else {
        existingHistory.unshift(todayRecord);
      }
      const mergedHistory = existingHistory
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 365);

      await Promise.all([
        AsyncStorage.setItem("tasbeeh_count", appwriteCount.toString()),
        AsyncStorage.setItem("tasbeeh_target", appwriteTarget.toString()),
        AsyncStorage.setItem("tasbeeh_lifetime_total", appwriteLifetime.toString()),
        AsyncStorage.setItem("tasbeeh_streak", appwriteStreak.toString()),
        AsyncStorage.setItem(LAST_ACTIVE_DATE_KEY, todayKey),
        AsyncStorage.setItem(DAILY_HISTORY_KEY, JSON.stringify(mergedHistory)),
        AsyncStorage.setItem(TOTAL_GOAL_KEY, (resolvedGoal?.totalGoal ?? DEFAULT_TOTAL_GOAL).toString()),
      ]);
      void recordTasbeehDebug("loadData:storage-written", {
        count: appwriteCount,
        lifetimeTotal: appwriteLifetime,
        streak: appwriteStreak,
      });

      if (
        resolvedGoal &&
        (resolvedGoal.currentStreak !== calculatedStreak.currentStreak ||
          resolvedGoal.longestStreak !== calculatedStreak.longestStreak)
      ) {
        await TasbeehService.createOrUpdateUserGoal(
          {
            currentStreak: calculatedStreak.currentStreak,
            longestStreak: calculatedStreak.longestStreak,
          },
          userId
        );
      }
    } catch (error) {
      console.error("Failed to load data from Appwrite:", error);
      void recordTasbeehDebug("loadData:error", { message: error instanceof Error ? error.message : String(error) });
      // Fallback to AsyncStorage
      await loadFromAsyncStorage(set, userId);
    }
  },

  refreshData: async (userId?: string) => {
    const state = get();
    void recordTasbeehDebug("refreshData:start", {
      userId: userId ?? null,
      state: { count: state.count, lifetimeTotal: state.lifetimeTotal, streak: state.streak },
    });
    if (state.loading) return;

    if (!(await isNetworkAvailable())) {
      void recordTasbeehDebug("refreshData:offline", { userId: userId ?? null });
      return;
    }

    // If increments are still queued (offline/in-flight), don't let a stale server
    // snapshot overwrite the local totals (Model B item 8: reload only after drain).
    if (await TasbeehEventSync.hasPendingEvents()) {
      void recordTasbeehDebug("refreshData:pending-events", {});
      void TasbeehEventSync.flushPendingEventQueue();
      return;
    }

    try {
      const [goal, todayProgress] = await Promise.all([
        TasbeehService.getUserGoal(userId),
        TasbeehService.getTodayProgress(userId),
      ]);

      if (!goal && !todayProgress) {
        await TasbeehService.syncFromLocalStorage(userId);
      }

      const [resolvedGoal, resolvedTodayProgress, calculatedStreak] = await Promise.all([
        goal || TasbeehService.getUserGoal(userId),
        todayProgress || TasbeehService.getTodayProgress(userId),
        TasbeehService.calculateStreak(userId),
      ]);

      const hasData = resolvedGoal !== null || resolvedTodayProgress !== null || calculatedStreak.currentStreak > 0;
      if (hasData) {
        // Monotonic guard: never let count/lifetimeTotal/streak regress from a stale read.
        const latestState = get();
        const lastActiveDate = await AsyncStorage.getItem(LAST_ACTIVE_DATE_KEY);
        const hasLocalCountForToday = lastActiveDate === getTodayKey();
        const appwriteLifetime = Math.max(
          resolvedGoal?.lifetimeTotal ?? latestState.lifetimeTotal,
          latestState.lifetimeTotal
        );
        const appwriteStreak = Math.max(calculatedStreak.currentStreak, latestState.streak);
        const appwriteCount = Math.max(
          resolvedTodayProgress?.count ?? 0,
          hasLocalCountForToday ? latestState.count : 0
        );
        const appwriteTarget = resolvedGoal?.dailyTarget ?? latestState.target;
        void recordTasbeehDebug("refreshData:server-result", {
          goal: resolvedGoal ? { lifetimeTotal: resolvedGoal.lifetimeTotal, currentStreak: resolvedGoal.currentStreak } : null,
          todayProgress: resolvedTodayProgress ? { count: resolvedTodayProgress.count } : null,
          calculatedStreak,
          applied: { count: appwriteCount, lifetimeTotal: appwriteLifetime, streak: appwriteStreak },
        });

        set({
          count: appwriteCount,
          target: appwriteTarget,
          lifetimeTotal: appwriteLifetime,
          streak: appwriteStreak,
        });

        const todayKey = getTodayKey();
        const existingHistory = await readDailyHistory();
        const todayIdx = existingHistory.findIndex((r) => r.date === todayKey);
        if (todayIdx >= 0) {
          existingHistory[todayIdx] = {
            ...existingHistory[todayIdx],
            count: appwriteCount,
            target: appwriteTarget,
          };
        } else {
          existingHistory.unshift({ date: todayKey, count: appwriteCount, target: appwriteTarget });
        }
        const mergedHistory = existingHistory
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, 365);

        await Promise.all([
          AsyncStorage.setItem("tasbeeh_count", appwriteCount.toString()),
          AsyncStorage.setItem("tasbeeh_target", appwriteTarget.toString()),
          AsyncStorage.setItem("tasbeeh_lifetime_total", appwriteLifetime.toString()),
          AsyncStorage.setItem("tasbeeh_streak", appwriteStreak.toString()),
          AsyncStorage.setItem(LAST_ACTIVE_DATE_KEY, todayKey),
          AsyncStorage.setItem(DAILY_HISTORY_KEY, JSON.stringify(mergedHistory)),
        ]);
      }

      if (
        resolvedGoal &&
        (resolvedGoal.currentStreak !== calculatedStreak.currentStreak ||
          resolvedGoal.longestStreak !== calculatedStreak.longestStreak)
      ) {
        await TasbeehService.createOrUpdateUserGoal(
          {
            currentStreak: calculatedStreak.currentStreak,
            longestStreak: calculatedStreak.longestStreak,
          },
          userId
        );
      }
    } catch (error) {
      console.error("Failed to refresh data:", error);
      void recordTasbeehDebug("refreshData:error", { message: error instanceof Error ? error.message : String(error) });
    }
  },

  increment: async (amount: number, userId?: string, sessionRecord?: TasbeehService.SessionRecord) => {
    if (amount <= 0) return;
    const current = get();
    const nextData = {
      count: current.count + amount,
      target: current.target,
      lifetimeTotal: current.lifetimeTotal + amount,
      streak: current.count === 0
        ? current.streak + 1
        : Math.max(current.streak, 1),
    };
    void recordTasbeehDebug("increment:local", { amount, before: current, after: nextData });
    const todayKey = getTodayKey();

    // Update local state synchronously; the network work remains queued below.
    set({ ...nextData, syncing: true });

    const task = async () => {

      // Persist a local checkpoint for crash recovery (item 7).
      await persistLocalSnapshot(nextData, todayKey, sessionRecord);
      if (!userId) {
        await AsyncStorage.setItem(TasbeehEventSync.GUEST_DATA_PENDING_KEY, "true");
      }

      // Append this increment batch before any network call (item 3).
      await TasbeehEventSync.enqueueSyncEvent(amount, current.target, userId, sessionRecord?.id);

      // Push queued events; events leave only on accepted:true (items 4-5).
      const remaining = await TasbeehEventSync.flushPendingEventQueue();
      set({ syncing: false, lastSyncTime: Date.now() });

      // Once the queue drains, reload authoritative totals (item 8).
      if (remaining === 0 && userId) {
        const now = Date.now();
        if (now - lastQueueReloadAt > QUEUE_RELOAD_THROTTLE_MS) {
          lastQueueReloadAt = now;
          await get().refreshData(userId).catch(() => {});
        }
      }
    };
    const nextQueue = saveQueue.then(task, task);
    saveQueue = nextQueue;
    return nextQueue;
  },

  saveData: async (newData, userId?: string, sessionRecord?: TasbeehService.SessionRecord) => {
    const task = async () => {
      try {
        const currentState = get();
        const todayKey = getTodayKey();
        const lastActiveDate = await AsyncStorage.getItem(LAST_ACTIVE_DATE_KEY);
        const isNewDay = Boolean(lastActiveDate && lastActiveDate !== todayKey);
        const localHistory = isNewDay ? await readDailyHistory() : null;
        const normalizedNewData = { ...newData };

        if (isNewDay && typeof newData.count === "number") {
          const incrementAmount = Math.max(0, newData.count - currentState.count);
          normalizedNewData.count = incrementAmount;
          normalizedNewData.streak = incrementAmount > 0
            ? calculateLocalStreak(localHistory ?? []) + 1
            : calculateLocalStreak(localHistory ?? []);
        }

        const updatedData = { ...currentState, ...normalizedNewData };

        // Update local state immediately for responsive UI
        set({ ...normalizedNewData, syncing: true });

        await persistLocalSnapshot(updatedData, todayKey, sessionRecord);

        const now = Date.now();
        set({ lastSyncTime: now });

        const syncedState = await syncPendingState(userId, updatedData);
        set({
          streak: syncedState?.streak ?? updatedData.streak,
          syncing: false,
        });
      } catch (error) {
        console.error("Failed to save data to Appwrite:", error);
        set({ syncing: false });
      }
    };

    const nextQueue = saveQueue.then(task, task);
    saveQueue = nextQueue;
    return nextQueue;
  },

  reload: async (userId?: string) => {
    set({ initialized: false });
    await get().loadData(userId);
  },

  retryPendingSync: async (userId?: string) => {
    // Model B: retry queued ledger events; never snapshot-sync increments (item 9).
    const remaining = await TasbeehEventSync.flushPendingEventQueue();
    void recordTasbeehDebug("retryPendingSync:complete", { userId: userId ?? null, remaining });
    if (remaining === 0 && userId) {
      await get().refreshData(userId).catch(() => {});
    }
    set({ syncing: false });
  },

  setGlobalRecitations: (total: number | null) => {
    set({ globalRecitations: total, globalRecitationsLoading: false });
  },

  reset: () => {
    set({ ...initialState, globalRecitations: get().globalRecitations });
  },

  loadProgressData: async (userId?: string) => {
    const state = get();

    if (state.progressLoading) {
      return;
    }

    if (state.progressInitialized && state.initializedUserId === userId) {
      return;
    }

    try {
      set({ progressLoading: true });

      if (!userId) {
        const localStats = await buildLocalProgressStats();
        set({
          progressStats: localStats,
          progressLoading: false,
          progressInitialized: true,
          initializedUserId: undefined,
        });
        void recordTasbeehDebug("loadProgressData:local-user", {});
        return;
      }

      if (!(await isNetworkAvailable())) {
        const localStats = await buildLocalProgressStats();
        set({
          progressStats: localStats,
          progressLoading: false,
          progressInitialized: true,
          initializedUserId: userId,
        });
        void recordTasbeehDebug("loadProgressData:offline", { userId: userId ?? null });
        return;
      }

      const [goal, history, calculatedStreak] = await Promise.all([
        TasbeehService.getUserGoal(userId),
        TasbeehService.getCurrentMonthHistory(userId),
        TasbeehService.calculateStreak(userId),
      ]);

      if (!goal && history.length === 0) {
        throw new Error("No progress data from Appwrite");
      }

      const lifetimeTotal = goal?.lifetimeTotal ?? 0;
      const currentStreak = Math.max(goal?.currentStreak ?? 0, calculatedStreak.currentStreak);
      const longestStreak = Math.max(goal?.longestStreak ?? 0, calculatedStreak.longestStreak);

      const todayRecord = history.find((record) => record.date === getTodayKey()) ?? history[0];
      const todaySessions = todayRecord?.sessions ?? [];

      const weeklyTotal = history
        .slice(0, 7)
        .reduce((sum, record) => sum + record.count, 0);

      const monthlyTotal = history.reduce((sum, record) => sum + record.count, 0);

      const bestDay =
        history.length > 0 ? Math.max(...history.map((r) => r.count)) : 0;

      const averagePerDay = Math.round(monthlyTotal / getElapsedDaysInCurrentMonth());

      const remainingGoal = Math.max(0, (goal?.totalGoal ?? DEFAULT_TOTAL_GOAL) - lifetimeTotal);
      const estimatedDays =
        averagePerDay > 0 ? Math.ceil(remainingGoal / averagePerDay) : 0;
      const finishDate = new Date();
      finishDate.setDate(finishDate.getDate() + estimatedDays);
      const estimatedFinishDate =
        averagePerDay > 0
          ? finishDate.toLocaleDateString("en-IN", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })
          : "—";

      const estimatedFinishDistance =
        averagePerDay > 0 ? formatTimeFromNow(estimatedDays) : "?";

      const dailyHistory = history.slice().reverse().map((record) => ({
        date: record.date,
        count: record.count,
        target: record.target,
      }));

      set({
        progressStats: {
          lifetimeTotal,
          currentStreak,
          longestStreak,
          averagePerDay,
          bestDay,
          todayCount: todayRecord?.count ?? 0,
          todayTarget: todayRecord?.target ?? 100,
          todaySessions: todaySessions.length,
          todaySessionTotal: todaySessions.reduce((sum, session) => sum + session.count, 0),
          weeklyTotal,
          monthlyTotal,
          estimatedFinishDate,
          estimatedFinishDistance,
          dailyHistory,
        },
        progressLoading: false,
        progressInitialized: true,
        initializedUserId: userId,
      });

      // Persist progress data to AsyncStorage for offline fallback
      await Promise.all([
        AsyncStorage.setItem("tasbeeh_lifetime_total", lifetimeTotal.toString()),
        AsyncStorage.setItem("tasbeeh_streak", currentStreak.toString()),
        AsyncStorage.setItem("tasbeeh_target", (goal?.dailyTarget ?? 100).toString()),
        AsyncStorage.setItem("tasbeeh_last_active_date", getTodayKey()),
        AsyncStorage.setItem(TOTAL_GOAL_KEY, (goal?.totalGoal ?? DEFAULT_TOTAL_GOAL).toString()),
        AsyncStorage.setItem(
          DAILY_HISTORY_KEY,
          JSON.stringify(history)
        ),
      ]);
    } catch (error) {
      console.error("Failed to load progress data:", error);
      const localStats = await buildLocalProgressStats();
      set({
        progressStats: localStats,
        progressLoading: false,
        progressInitialized: true,
        initializedUserId: userId,
      });
    }
  },

  refreshProgressData: async (userId?: string) => {
    try {
      if (!userId) {
        const localStats = await buildLocalProgressStats();
        set({ progressStats: localStats });
        return;
      }

      if (!(await isNetworkAvailable())) {
        void recordTasbeehDebug("refreshProgressData:offline", { userId: userId ?? null });
        return;
      }

      const [goal, history, calculatedStreak] = await Promise.all([
        TasbeehService.getUserGoal(userId),
        TasbeehService.getCurrentMonthHistory(userId),
        TasbeehService.calculateStreak(userId),
      ]);

      const currentState = get();
      const lifetimeTotal = Math.max(
        goal?.lifetimeTotal ?? 0,
        currentState.progressStats?.lifetimeTotal ?? 0
      );
      const currentStreak = Math.max(
        goal?.currentStreak ?? 0,
        calculatedStreak.currentStreak,
        currentState.progressStats?.currentStreak ?? 0
      );
      const longestStreak = goal?.longestStreak ?? currentState.progressStats?.longestStreak ?? 0;

      // Offline guard — don't overwrite with empty data
      const hasData = goal !== null || history.length > 0;
      if (!hasData) return;

      const todayRecord = history.find((record) => record.date === getTodayKey()) ?? history[0];

      const weeklyTotal = history
        .slice(0, 7)
        .reduce((sum, record) => sum + record.count, 0);
      const monthlyTotal = history.reduce((sum, record) => sum + record.count, 0);
      const bestDay = history.length > 0 ? Math.max(...history.map((r) => r.count)) : 0;
      const averagePerDay = Math.round(monthlyTotal / getElapsedDaysInCurrentMonth());

      const remainingGoal = Math.max(0, (goal?.totalGoal ?? DEFAULT_TOTAL_GOAL) - lifetimeTotal);
      const estimatedDays = averagePerDay > 0 ? Math.ceil(remainingGoal / averagePerDay) : 0;
      const finishDate = new Date();
      finishDate.setDate(finishDate.getDate() + estimatedDays);

      const dailyHistory = history.slice().reverse().map((record) => ({
        date: record.date,
        count: record.count,
        target: record.target,
      }));

      set({
        progressStats: {
          lifetimeTotal,
          currentStreak,
          longestStreak,
          averagePerDay,
          bestDay,
          todayCount: todayRecord?.count ?? 0,
          todayTarget: todayRecord?.target ?? 100,
          todaySessions: todayRecord?.sessions?.length ?? 0,
          todaySessionTotal: todayRecord?.sessions?.reduce((sum, s) => sum + s.count, 0) ?? 0,
          weeklyTotal,
          monthlyTotal,
          estimatedFinishDate:
            averagePerDay > 0
              ? finishDate.toLocaleDateString("en-IN", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })
              : "—",
          estimatedFinishDistance: averagePerDay > 0 ? formatTimeFromNow(estimatedDays) : "?",
          dailyHistory,
        },
      });

      await Promise.all([
        AsyncStorage.setItem("tasbeeh_lifetime_total", lifetimeTotal.toString()),
        AsyncStorage.setItem("tasbeeh_streak", currentStreak.toString()),
        AsyncStorage.setItem("tasbeeh_target", (goal?.dailyTarget ?? 100).toString()),
        AsyncStorage.setItem("tasbeeh_last_active_date", getTodayKey()),
        AsyncStorage.setItem(DAILY_HISTORY_KEY, JSON.stringify(history)),
      ]);
    } catch (error) {
      console.error("Failed to refresh progress data:", error);
    }
  },

  loadPlannerData: async (userId?: string) => {
    const state = get();

    if (state.plannerLoading) {
      return;
    }

    if (state.plannerInitialized && state.initializedUserId === userId) {
      return;
    }

    try {
      set({ plannerLoading: true });

      if (!userId) {
        const localPlannerData = await buildLocalPlannerData();
        set({
          plannerData: localPlannerData,
          plannerLoading: false,
          plannerInitialized: true,
          initializedUserId: undefined,
        });
        void recordTasbeehDebug("loadPlannerData:local-user", {});
        return;
      }

      if (!(await isNetworkAvailable())) {
        const localPlannerData = await buildLocalPlannerData();
        set({
          plannerData: localPlannerData,
          plannerLoading: false,
          plannerInitialized: true,
          initializedUserId: userId,
        });
        void recordTasbeehDebug("loadPlannerData:offline", { userId: userId ?? null });
        return;
      }

      const goal = await TasbeehService.getUserGoal(userId);

      if (!goal) {
        throw new Error("No planner data from Appwrite");
      }

      const plannerLifetime = goal?.lifetimeTotal ?? 0;
      const plannerTotalGoal = goal?.totalGoal ?? DEFAULT_TOTAL_GOAL;
      const plannerDailyTarget = goal?.dailyTarget ?? DEFAULT_PLANNER_DAILY_TARGET;

      set({
        plannerData: {
          lifetimeTotal: plannerLifetime,
          totalGoal: plannerTotalGoal,
          dailyTarget: plannerDailyTarget,
        },
        plannerLoading: false,
        plannerInitialized: true,
        initializedUserId: userId,
      });

      await Promise.all([
        AsyncStorage.setItem("tasbeeh_lifetime_total", plannerLifetime.toString()),
        AsyncStorage.setItem("tasbeeh_target", plannerDailyTarget.toString()),
        AsyncStorage.setItem(TOTAL_GOAL_KEY, plannerTotalGoal.toString()),
      ]);
    } catch (error) {
      console.error("Failed to load planner data:", error);
      const localPlannerData = await buildLocalPlannerData();
      set({
        plannerData: localPlannerData,
        plannerLoading: false,
        plannerInitialized: true,
        initializedUserId: userId,
      });
    }
  },

  refreshPlannerData: async (userId?: string) => {
    try {
      if (!userId) {
        const localPlannerData = await buildLocalPlannerData();
        set({ plannerData: localPlannerData });
        return;
      }

      if (!(await isNetworkAvailable())) {
        void recordTasbeehDebug("refreshPlannerData:offline", { userId: userId ?? null });
        return;
      }

      const goal = await TasbeehService.getUserGoal(userId);

      const currentState = get();
      const plannerLifetime = Math.max(
        goal?.lifetimeTotal ?? 0,
        currentState.plannerData?.lifetimeTotal ?? 0
      );
      const plannerTotalGoal = goal?.totalGoal ?? currentState.plannerData?.totalGoal ?? DEFAULT_TOTAL_GOAL;
      const plannerDailyTarget = goal?.dailyTarget ?? currentState.plannerData?.dailyTarget ?? DEFAULT_PLANNER_DAILY_TARGET;

      set({
        plannerData: {
          lifetimeTotal: plannerLifetime,
          totalGoal: plannerTotalGoal,
          dailyTarget: plannerDailyTarget,
        },
      });

      await Promise.all([
        AsyncStorage.setItem("tasbeeh_lifetime_total", plannerLifetime.toString()),
        AsyncStorage.setItem("tasbeeh_target", plannerDailyTarget.toString()),
        AsyncStorage.setItem(TOTAL_GOAL_KEY, plannerTotalGoal.toString()),
      ]);
    } catch (error) {
      console.error("Failed to refresh planner data:", error);
    }
  },

  updateDailyTarget: async (newTarget: number, userId?: string) => {
    try {
      await TasbeehService.createOrUpdateUserGoal(
        {
          dailyTarget: newTarget,
        },
        userId
      );

      await AsyncStorage.setItem("tasbeeh_target", newTarget.toString());

      const state = get();
      if (state.plannerData) {
        set({
          plannerData: {
            ...state.plannerData,
            dailyTarget: newTarget,
          },
          target: newTarget,
        });
      }
    } catch (error) {
      console.error("Failed to update daily target:", error);
      throw error;
    }
  },

  updateTotalGoal: async (newGoal: number, userId?: string) => {
    try {
      await TasbeehService.createOrUpdateUserGoal(
        {
          totalGoal: newGoal,
        },
        userId
      );

      await AsyncStorage.setItem(TOTAL_GOAL_KEY, newGoal.toString());

      const state = get();
      if (state.plannerData) {
        set({
          plannerData: {
            ...state.plannerData,
            totalGoal: newGoal,
          },
        });
      }
    } catch (error) {
      console.error("Failed to update total goal:", error);
      throw error;
    }
  },
}));

async function loadFromAsyncStorage(
  set: (state: Partial<TasbeehState>) => void,
  userId?: string,
) {
  try {
    const [countStr, targetStr, lifetimeStr, streakStr, lastActiveDate, history] = await Promise.all([
      AsyncStorage.getItem("tasbeeh_count"),
      AsyncStorage.getItem("tasbeeh_target"),
      AsyncStorage.getItem("tasbeeh_lifetime_total"),
      AsyncStorage.getItem("tasbeeh_streak"),
      AsyncStorage.getItem(LAST_ACTIVE_DATE_KEY),
      readDailyHistory(),
    ]);

    const todayKey = getTodayKey();
    const isToday = lastActiveDate === todayKey;

    const currentState = useTasbeehStore.getState();
    const storedCount = isToday && countStr ? parseInt(countStr, 10) : 0;
    const storedLifetime = lifetimeStr ? parseInt(lifetimeStr, 10) : 0;
    const storedStreak = streakStr ? parseInt(streakStr, 10) : 0;
    // Daily history is authoritative for streak continuity. The cached streak can
    // be stale after an idle day, so never let it preserve a broken streak.
    const localStreak = calculateLocalStreak(history);
    void recordTasbeehDebug("storage:read", {
      isToday,
      lastActiveDate,
      raw: { count: countStr, lifetimeTotal: lifetimeStr, streak: streakStr },
      parsed: { count: storedCount, lifetimeTotal: storedLifetime, streak: storedStreak },
    });

    set({
      count: Math.max(storedCount, isToday ? currentState.count : 0),
      target: targetStr ? parseInt(targetStr, 10) : 100,
      lifetimeTotal: Math.max(storedLifetime, currentState.lifetimeTotal),
      streak: localStreak,
      loading: false,
      syncing: false,
      initialized: true,
      initializedUserId: userId,
    });
    void recordTasbeehDebug("storage:applied", {
      count: Math.max(storedCount, isToday ? currentState.count : 0),
      lifetimeTotal: Math.max(storedLifetime, currentState.lifetimeTotal),
      streak: localStreak,
    });

    if (!isToday && countStr && parseInt(countStr, 10) > 0) {
      await AsyncStorage.setItem("tasbeeh_count", "0");
    }
  } catch (error) {
    console.error("Failed to load from AsyncStorage:", error);
    void recordTasbeehDebug("storage:error", { message: error instanceof Error ? error.message : String(error) });
    set({ loading: false, initialized: true, initializedUserId: undefined });
  }
}

type SyncPayload = Pick<TasbeehState, "count" | "target" | "lifetimeTotal" | "streak"> & {
  date: string;
  sessions?: TasbeehService.SessionRecord[];
};

async function persistLocalSnapshot(
  data: Pick<TasbeehState, "count" | "target" | "lifetimeTotal" | "streak">,
  todayKey: string,
  sessionRecord?: TasbeehService.SessionRecord
) {
  const history = await readDailyHistory();
  const existingIndex = history.findIndex((record) => record.date === todayKey);
  const existingRecord = existingIndex >= 0 ? history[existingIndex] : undefined;
  const nextSessions = sessionRecord
    ? [...(existingRecord?.sessions ?? []), sessionRecord]
    : existingRecord?.sessions;
  const nextRecord: DailyRecord = {
    date: todayKey,
    count: data.count,
    target: data.target,
    ...(nextSessions ? { sessions: nextSessions } : {}),
  };

  if (existingIndex >= 0) {
    history[existingIndex] = nextRecord;
  } else {
    history.unshift(nextRecord);
  }

  const trimmedHistory = history
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 365);

  const state = useTasbeehStore.getState();
  const storedTotalGoal = await AsyncStorage.getItem(TOTAL_GOAL_KEY);
  const totalGoal = state.plannerData?.totalGoal
    ?? ((storedTotalGoal ? parseInt(storedTotalGoal, 10) : 0) || DEFAULT_TOTAL_GOAL);

  await Promise.all([
    AsyncStorage.setItem("tasbeeh_count", data.count.toString()),
    AsyncStorage.setItem("tasbeeh_target", data.target.toString()),
    AsyncStorage.setItem("tasbeeh_lifetime_total", data.lifetimeTotal.toString()),
    AsyncStorage.setItem("tasbeeh_streak", data.streak.toString()),
    AsyncStorage.setItem(LAST_ACTIVE_DATE_KEY, todayKey),
    AsyncStorage.setItem(DAILY_HISTORY_KEY, JSON.stringify(trimmedHistory)),
    AsyncStorage.setItem(TOTAL_GOAL_KEY, totalGoal.toString()),
    AsyncStorage.setItem(
      PENDING_SYNC_KEY,
      JSON.stringify({
        count: data.count,
        target: data.target,
        lifetimeTotal: data.lifetimeTotal,
        streak: data.streak,
        date: todayKey,
        ...(nextRecord.sessions ? { sessions: nextRecord.sessions } : {}),
      } satisfies SyncPayload)
    ),
  ]);
}

async function readDailyHistory(): Promise<DailyRecord[]> {
  try {
    const historyStr = await AsyncStorage.getItem(DAILY_HISTORY_KEY);
    if (!historyStr) {
      return [];
    }

    const parsed = JSON.parse(historyStr) as DailyRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error("Failed to read daily history:", error);
    return [];
  }
}

async function syncPendingState(
  userId: string | undefined,
  fallbackData: Pick<TasbeehState, "count" | "target" | "lifetimeTotal" | "streak">
) {
  const pendingStr = await AsyncStorage.getItem(PENDING_SYNC_KEY);
  const pending = pendingStr ? (JSON.parse(pendingStr) as SyncPayload) : null;
  const syncData = pending ?? { ...fallbackData, date: getTodayKey() };

  const dailyProgress = await TasbeehService.createOrUpdateDailyProgress(
    syncData.count,
    syncData.target,
    userId,
    syncData.date,
    syncData.sessions
  );

  if (!dailyProgress) {
    return null;
  }

  const calculatedStreak = await TasbeehService.calculateStreak(userId);
  const syncedStreak = Math.max(syncData.streak, calculatedStreak.currentStreak);

  const goal = await TasbeehService.createOrUpdateUserGoal(
    {
      lifetimeTotal: syncData.lifetimeTotal,
      currentStreak: syncedStreak,
      longestStreak: calculatedStreak.longestStreak,
      dailyTarget: syncData.target,
    },
    userId
  );

  if (!goal) {
    return null;
  }

  await AsyncStorage.removeItem(PENDING_SYNC_KEY);
  await AsyncStorage.setItem("tasbeeh_streak", syncedStreak.toString());

  return {
    streak: syncedStreak,
  };
}

async function buildLocalProgressStats(): Promise<ProgressStats> {
  const [targetStr, lifetimeStr, streakStr, totalGoalStr, history] = await Promise.all([
    AsyncStorage.getItem("tasbeeh_target"),
    AsyncStorage.getItem("tasbeeh_lifetime_total"),
    AsyncStorage.getItem("tasbeeh_streak"),
    AsyncStorage.getItem(TOTAL_GOAL_KEY),
    readDailyHistory(),
  ]);

  const target = targetStr ? parseInt(targetStr, 10) : 100;
  const lifetimeTotal = lifetimeStr ? parseInt(lifetimeStr, 10) : 0;
  const storedStreak = streakStr ? parseInt(streakStr, 10) : 0;
  const streak = Math.max(storedStreak, calculateLocalStreak(history));
  const totalGoal = totalGoalStr ? parseInt(totalGoalStr, 10) : DEFAULT_TOTAL_GOAL;
  const todayRecord = history.find((record) => record.date === getTodayKey());
  const todaySessions = todayRecord?.sessions ?? [];
  const currentMonthHistory = history
    .filter((record) => record.date >= getMonthStartKey())
    .sort((a, b) => b.date.localeCompare(a.date));
  const weeklyTotal = currentMonthHistory.slice(0, 7).reduce((sum, record) => sum + record.count, 0);
  const monthlyTotal = currentMonthHistory.reduce((sum, record) => sum + record.count, 0);
  const bestDay = currentMonthHistory.length > 0 ? Math.max(...currentMonthHistory.map((record) => record.count)) : 0;
  const averagePerDay = Math.round(monthlyTotal / getElapsedDaysInCurrentMonth());
  const remainingGoal = Math.max(0, totalGoal - lifetimeTotal);
  const estimatedDays = averagePerDay > 0 ? Math.ceil(remainingGoal / averagePerDay) : 0;
  const finishDate = new Date();
  finishDate.setDate(finishDate.getDate() + estimatedDays);

  return {
    lifetimeTotal,
    currentStreak: streak,
    longestStreak: streak,
    averagePerDay,
    bestDay,
    todayCount: todayRecord?.count ?? 0,
    todayTarget: todayRecord?.target ?? target,
    todaySessions: todaySessions.length,
    todaySessionTotal: todaySessions.reduce((sum, session) => sum + session.count, 0),
    weeklyTotal,
    monthlyTotal,
    estimatedFinishDate:
      averagePerDay > 0
        ? finishDate.toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : "-",
    estimatedFinishDistance: averagePerDay > 0 ? formatTimeFromNow(estimatedDays) : "?",
    dailyHistory: currentMonthHistory.slice().reverse(),
  };
}

function calculateLocalStreak(history: DailyRecord[]): number {
  const activeDates = history
    .filter((record) => record.count > 0)
    .map((record) => record.date)
    .sort((a, b) => b.localeCompare(a));

  if (activeDates.length === 0) return 0;

  const today = getTodayKey();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  if (activeDates[0] !== today && activeDates[0] !== yesterdayKey) return 0;

  let streak = 1;
  for (let index = 1; index < activeDates.length; index += 1) {
    const previous = new Date(`${activeDates[index - 1]}T00:00:00`);
    previous.setDate(previous.getDate() - 1);
    const expected = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, "0")}-${String(previous.getDate()).padStart(2, "0")}`;
    if (activeDates[index] !== expected) break;
    streak += 1;
  }
  return streak;
}

async function buildLocalPlannerData(): Promise<PlannerData> {
  const [targetStr, lifetimeStr, totalGoalStr] = await Promise.all([
    AsyncStorage.getItem("tasbeeh_target"),
    AsyncStorage.getItem("tasbeeh_lifetime_total"),
    AsyncStorage.getItem(TOTAL_GOAL_KEY),
  ]);

  return {
    lifetimeTotal: lifetimeStr ? parseInt(lifetimeStr, 10) : 0,
    totalGoal: totalGoalStr ? parseInt(totalGoalStr, 10) : DEFAULT_TOTAL_GOAL,
    dailyTarget: targetStr ? parseInt(targetStr, 10) : DEFAULT_PLANNER_DAILY_TARGET,
  };
}
