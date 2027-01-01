<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import type { PluginSDK, QueryParam } from "@treeline-money/plugin-sdk";
  import { addDays, everyDays, everyMonths, fromDay, toDay } from "./dates";
  import Ask from "./Ask.svelte";
  import CurrencyTabs from "./CurrencyTabs.svelte";
  import { currencyOfAccounts, loadCurrencies } from "./currencies";

  interface Props {
    sdk: PluginSDK;
  }
  let { sdk }: Props = $props();

  // Types
  interface PluginSettings {
    selectedAccountIds?: string[];
    horizonMonths?: number;
    currency?: string;
  }

  interface ScheduledItem {
    id: string;
    series_id: string | null;
    description: string;
    amount: number;
    date: string;
  }

  interface Account {
    id: string;
    name: string;
    balance: number;
    type: string | null;
    owed: boolean;
    balanceDay: string | null;
    /** In the last 90 days */
    payments: number;
  }

  interface Suggestion {
    description: string;
    amount: number;
    frequency: string;
    interval_days: number;
    last_date: string;
    occurrence_count: number;
  }

  interface ProjectedItem extends ScheduledItem {
    running_balance: number;
  }

  // State. Items and accounts are those in the currency that's shown.
  let currencies = $state<string[]>([]);
  let chosenCurrency = $state<string | null>(null);
  let currency = $derived(currencies.find(c => c === chosenCurrency) ?? currencies[0]);
  // Only needed if there are several
  let ownCurrency = $derived(currencies.length > 1 ? currency : null);
  let items = $state<ScheduledItem[]>([]);
  let accounts = $state<Account[]>([]);
  let selectedAccountIds = $state<Set<string>>(new Set());
  let arrivedToday = $state<[accountId: string, amount: number][]>([]);
  let suggestions = $state<Suggestion[]>([]);
  let isLoading = $state(true);
  let horizonMonths = $state(3);
  let cursorIndex = $state(0);

  // Modal state
  let showAddModal = $state(false);
  let showEditModal = $state(false);
  let showExtendModal = $state(false);
  let editingItem = $state<ScheduledItem | null>(null);
  let deleting = $state<{ item: ScheduledItem; series: boolean } | null>(null);
  let extendDurationMonths = $state(3);

  // Form state
  let formDescription = $state("");
  let formAmount = $state("");
  let formIsIncome = $state(false);
  let formScheduleType = $state<"once" | "recurring">("once");
  let formDate = $state("");
  let formFrequency = $state("monthly");
  let formStartDate = $state("");
  let formDurationMonths = $state(3);
  let formDayOfMonth = $state(1); // 1-28 or 0 for "last day"

  // Refs
  let containerEl = $state<HTMLDivElement | null>(null);

  // Computed
  let startingBalance = $derived(
    accounts
      .filter(a => selectedAccountIds.has(a.id))
      .reduce((sum, a) => sum + a.balance, 0)
  );

  let projectedItems = $derived.by(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const horizonDate = new Date(today);
    horizonDate.setMonth(horizonDate.getMonth() + horizonMonths);

    // What's planned for today and has arrived is in today's balance. It's only taken as the
    // same if it has exactly that amount.
    const upToDate = new Set(accounts.filter(a => selectedAccountIds.has(a.id) && (a.balanceDay ?? "") >= toDay(today)).map(a => a.id));
    const arrived = arrivedToday.filter(([id]) => upToDate.has(id)).map(([, amount]) => Math.round(amount * 100));

    // Filter items within horizon and sort by date
    const filtered = items
      .filter(item => {
        const itemDate = new Date(item.date + 'T00:00:00');
        return itemDate >= today && itemDate <= horizonDate;
      })
      .filter(item => {
        const same = item.date === toDay(today) ? arrived.indexOf(Math.round(item.amount * 100)) : -1;
        if (same === -1) return true;
        arrived.splice(same, 1);
        return false;
      })
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // Calculate running balance
    let balance = startingBalance;
    return filtered.map(item => {
      balance = Math.round((balance + item.amount) * 100) / 100;
      return { ...item, running_balance: balance };
    });
  });

  let lowestBalance = $derived(
    projectedItems.length > 0
      ? Math.min(startingBalance, ...projectedItems.map(p => p.running_balance))
      : startingBalance
  );

  let endingBalance = $derived(
    projectedItems.length > 0
      ? projectedItems[projectedItems.length - 1].running_balance
      : startingBalance
  );

  let totalIncome = $derived(
    projectedItems.filter(p => p.amount > 0).reduce((sum, p) => sum + p.amount, 0)
  );

  let totalExpenses = $derived(
    projectedItems.filter(p => p.amount < 0).reduce((sum, p) => sum + Math.abs(p.amount), 0)
  );

  let selectedItem = $derived(
    cursorIndex < projectedItems.length ? projectedItems[cursorIndex] : null
  );

  // Chart data points (starting balance + all projected items)
  let chartData = $derived.by(() => {
    const todayStr = toDay(new Date());

    // Start with today's balance
    const points: { date: string; balance: number; label: string }[] = [
      { date: todayStr, balance: startingBalance, label: 'Today' }
    ];

    // Add each projected item
    for (const item of projectedItems) {
      points.push({
        date: item.date,
        balance: item.running_balance,
        label: item.description
      });
    }

    return points;
  });

  // Chart dimensions and scales
  let chartBounds = $derived.by(() => {
    if (chartData.length === 0) return { minBal: 0, maxBal: 1000, minDate: new Date(), maxDate: new Date() };

    const balances = chartData.map(p => p.balance);
    const minBal = Math.min(0, ...balances); // Always include 0 line
    const maxBal = Math.max(...balances);
    const padding = (maxBal - minBal) * 0.1 || 100;

    const dates = chartData.map(p => new Date(p.date + 'T00:00:00'));

    return {
      minBal: minBal - padding,
      maxBal: maxBal + padding,
      minDate: dates[0],
      maxDate: dates[dates.length - 1]
    };
  });

  // Lifecycle
  let unsubscribe: (() => void) | null = null;

  async function reloadData() {
    const settings = await sdk.settings.get<PluginSettings>() || {};
    if (settings.currency) chosenCurrency = settings.currency;
    currencies = await loadCurrencies(sdk, "accounts", ["plugin_cashflow.scheduled"], async () => {
      const planned = await currencyOfAccounts(sdk, settings.selectedAccountIds ?? []);
      if (planned) {
        await sdk.execute("UPDATE plugin_cashflow.scheduled SET currency = ? WHERE currency IS NULL", [planned]);
      }
    });
    await loadAccounts();
    await loadItems();
    await loadSuggestions();
  }

  onMount(async () => {
    unsubscribe = sdk.onDataRefresh(() => {
      reloadData();
    });

    // Tables are created by migrations in index.ts - just load data
    try {
      await reloadData();
    } catch (e) {
      sdk.toast.error("Couldn't load your cash flow", e instanceof Error ? e.message : String(e));
    }
    isLoading = false;

    containerEl?.focus();
  });

  onDestroy(() => {
    if (unsubscribe) unsubscribe();
  });

  async function chooseCurrency(chosen: string) {
    const settings = await sdk.settings.get<PluginSettings>() || {};
    await sdk.settings.set({ ...settings, currency: chosen });
    cursorIndex = 0;
    await reloadData();
  }

  async function loadAccounts() {
    try {
      // Get all accounts with balance from snapshots
      // User chooses which accounts to include in cash flow projection
      const rows = await sdk.query<any>(`
        WITH latest_snapshots AS (
          SELECT
            account_id,
            balance,
            snapshot_time,
            ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY snapshot_time DESC) as rn
          FROM balance_snapshots
        )
        SELECT
          a.account_id,
          COALESCE(NULLIF(a.nickname, ''), NULLIF(a.name, ''), a.account_type, 'Account') as display_name,
          COALESCE(s.balance, 0) as balance,
          a.account_type,
          a.classification,
          s.snapshot_time::DATE::VARCHAR as balance_day,
          (SELECT COUNT(*) FROM transactions t
           WHERE t.account_id = a.account_id AND t.amount < 0 AND t.transaction_date >= ?::DATE - INTERVAL 90 DAY) as payments
        FROM accounts a
        LEFT JOIN latest_snapshots s ON a.account_id = s.account_id AND s.rn = 1
        ${ownCurrency ? "WHERE a.currency = ?" : ""}
        ORDER BY COALESCE(NULLIF(a.nickname, ''), NULLIF(a.name, ''), a.account_type, 'Account')
      `, [toDay(new Date()), ...(ownCurrency ? [ownCurrency] : [])]);
      accounts = rows.map((r: any) => ({
        id: r[0] as string,
        name: r[1] as string,
        balance: r[2] as number,
        type: r[3] as string | null,
        owed: r[4] === "liability",
        balanceDay: r[5] as string | null,
        payments: Number(r[6]),
      }));
      arrivedToday = await sdk.query<[string, number]>(
        "SELECT account_id, amount FROM transactions WHERE transaction_date = ?::DATE",
        [toDay(new Date())]
      );

      // Load saved settings
      const settings = await sdk.settings.get<PluginSettings>() || {};

      // Restore horizon if saved
      if (settings.horizonMonths) {
        horizonMonths = settings.horizonMonths;
      }

      // Those chosen before that still exist. Otherwise the account that most is paid from.
      const ids = new Set(accounts.map(a => a.id));
      const chosen = (settings.selectedAccountIds ?? []).filter(id => ids.has(id));
      const busiest = [...accounts].sort((a, b) => b.payments - a.payments);
      const usual = busiest.find(a => ["checking", "depository"].includes(a.type?.toLowerCase() ?? "")) ?? busiest.find(a => !a.owed) ?? busiest[0];
      selectedAccountIds = new Set(chosen.length > 0 || !usual ? chosen : [usual.id]);
    } catch (e) {
      console.error("Failed to load accounts", e);
    }
  }

  async function loadItems() {
    try {
      const rows = await sdk.query<any>(
        `SELECT id, series_id, description, amount, date FROM plugin_cashflow.scheduled
         ${ownCurrency ? "WHERE currency = ?" : ""} ORDER BY date`,
        ownCurrency ? [ownCurrency] : []
      );
      items = rows.map((r: any) => ({
        id: r[0] as string,
        series_id: r[1] as string | null,
        description: r[2] as string,
        amount: r[3] as number,
        date: r[4] as string,
      }));
    } catch (e) {
      console.error("Failed to load items", e);
    }
  }

  // Auto-detection SQL for suggestions (filtered by selected accounts)
  function getSuggestionSQL(accountIds: string[]): { sql: string; params: QueryParam[] } {
    const accountFilter = accountIds.length > 0
      ? `AND account_id IN (${accountIds.map(() => '?').join(', ')})`
      : ownCurrency ? `AND currency = '${ownCurrency.replace(/'/g, "''")}'` : '';

    const sql = `WITH base_transactions AS (
  SELECT
    ROUND(amount, 2) as norm_amount,
    UPPER(description) as upper_desc,
    description,
    amount,
    transaction_date
  FROM transactions
  WHERE description IS NOT NULL AND description != ''
  ${accountFilter}
),
canonical_merchants AS (
  SELECT DISTINCT ON (norm_amount)
    norm_amount,
    upper_desc as canonical_desc
  FROM base_transactions
  ORDER BY norm_amount, transaction_date ASC
),
grouped_transactions AS (
  SELECT
    b.norm_amount,
    b.description,
    b.amount,
    b.transaction_date,
    CASE
      WHEN jaro_winkler_similarity(b.upper_desc, c.canonical_desc) > 0.7
      THEN c.canonical_desc
      ELSE b.upper_desc
    END as merchant_group
  FROM base_transactions b
  LEFT JOIN canonical_merchants c ON b.norm_amount = c.norm_amount
),
merchant_transactions AS (
  SELECT
    merchant_group,
    norm_amount,
    description as merchant,
    amount,
    transaction_date,
    LAG(transaction_date) OVER (
      PARTITION BY merchant_group, norm_amount
      ORDER BY transaction_date
    ) as prev_date
  FROM grouped_transactions
),
merchant_intervals AS (
  SELECT
    merchant_group,
    norm_amount,
    merchant,
    amount,
    transaction_date,
    DATEDIFF('day', prev_date, transaction_date) as interval_days
  FROM merchant_transactions
  WHERE prev_date IS NOT NULL
),
merchant_stats AS (
  SELECT
    FIRST(mi.merchant) as description,
    AVG(mi.amount) as avg_amount,
    COUNT(*) + 1 as occurrence_count,
    MEDIAN(mi.interval_days) as avg_interval, -- a skipped month doesn't make it quarterly
    STDDEV(mi.interval_days) as stddev_interval,
    MAX(mi.transaction_date) as last_date
  FROM merchant_intervals mi
  GROUP BY mi.merchant_group, mi.norm_amount
  HAVING
    COUNT(*) >= 2
    AND AVG(mi.interval_days) BETWEEN 5 AND 400
    AND (STDDEV(mi.interval_days) IS NULL OR STDDEV(mi.interval_days) < AVG(mi.interval_days) * 0.7)
)
SELECT description, avg_amount, occurrence_count, avg_interval, last_date
FROM merchant_stats
ORDER BY ABS(avg_amount) DESC`;
    return { sql, params: [...accountIds] };
  }

  async function loadSuggestions() {
    try {
      const { sql, params } = getSuggestionSQL(Array.from(selectedAccountIds));
      const rows = await sdk.query<any>(sql, params);
      const all: Suggestion[] = rows.map((r: any) => {
        const interval = Math.round(r[3] as number);
        let frequency = "monthly";
        if (interval <= 8) frequency = "weekly";
        else if (interval <= 16) frequency = "biweekly";
        else if (interval <= 35) frequency = "monthly";
        else if (interval <= 100) frequency = "quarterly";
        else frequency = "annual";

        return {
          description: r[0] as string,
          amount: Math.round((r[1] as number) * 100) / 100,
          occurrence_count: r[2] as number,
          interval_days: interval,
          frequency,
          last_date: r[4] as string,
        };
      });
      // Not what has stopped, and not what's planned already
      const today = fromDay(toDay(new Date())).getTime();
      suggestions = all.filter(s => {
        const daysAgo = (today - fromDay(s.last_date).getTime()) / 86_400_000;
        const planned = items.some(i => i.description === s.description && Math.abs(i.amount - s.amount) < 0.005 && i.date >= toDay(new Date()));
        return daysAgo <= Math.max(45, s.interval_days * 2) && !planned;
      });
    } catch (e) {
      console.error("Failed to load suggestions", e);
    }
  }

  // Actions
  async function toggleAccount(accountId: string) {
    const newSelection = new Set(selectedAccountIds);
    if (newSelection.has(accountId)) {
      newSelection.delete(accountId);
    } else {
      newSelection.add(accountId);
    }
    selectedAccountIds = newSelection;
    // Save to plugin settings
    const settings = await sdk.settings.get<PluginSettings>() || {};
    // Those in other currencies aren't shown now, but stay selected.
    const shown = new Set(accounts.map(a => a.id));
    const others = (settings.selectedAccountIds ?? []).filter(id => !shown.has(id));
    settings.selectedAccountIds = [...others, ...newSelection];
    await sdk.settings.set(settings);
    // Reload suggestions for new account selection
    await loadSuggestions();
  }

  function openAddModal(suggestion?: Suggestion) {
    const today = new Date();
    const todayStr = toDay(today);
    const currentMonth = todayStr.substring(0, 7); // YYYY-MM

    if (suggestion) {
      formDescription = suggestion.description;
      formAmount = Math.abs(suggestion.amount).toString();
      formIsIncome = suggestion.amount > 0;
      formScheduleType = "recurring";
      formFrequency = suggestion.frequency;

      // Get day of month from last transaction, clamping to 1-28 or 0 for last day
      const lastDate = fromDay(suggestion.last_date);
      const dayOfLastTx = lastDate.getDate();
      formDayOfMonth = dayOfLastTx > 28 ? 0 : dayOfLastTx; // 29+ becomes "last day"

      // For weekly/biweekly, calculate next occurrence
      if (suggestion.frequency === "weekly" || suggestion.frequency === "biweekly") {
        let nextDate = new Date(lastDate);
        nextDate.setDate(nextDate.getDate() + suggestion.interval_days);
        while (nextDate < today) {
          nextDate.setDate(nextDate.getDate() + suggestion.interval_days);
        }
        formStartDate = toDay(nextDate);
      } else {
        // The first time that's still to come
        const every = getIntervalMonths(suggestion.frequency);
        const [next] = everyMonths(lastDate.getFullYear(), lastDate.getMonth(), formDayOfMonth, every, 240)
          .filter(day => day > suggestion.last_date.slice(0, 10) && day >= todayStr);
        formStartDate = (next ?? todayStr).substring(0, 7);
      }
      formDurationMonths = suggestion.frequency === "annual" ? 12 : 3;
    } else {
      formDescription = "";
      formAmount = "";
      formIsIncome = false;
      formScheduleType = "once";
      formDate = todayStr;
      formFrequency = "monthly";
      formStartDate = currentMonth;
      formDayOfMonth = today.getDate() > 28 ? 28 : today.getDate();
      formDurationMonths = 3;
    }
    showAddModal = true;
  }

  function closeAddModal() {
    showAddModal = false;
  }

  function generateId(): string {
    return crypto.randomUUID();
  }

  function isComplete(day: string): boolean {
    if (formDescription.trim() && parseFloat(formAmount) && day) return true;
    sdk.toast.error("Please fill in description, amount and date");
    return false;
  }

  async function saveNewItem() {
    if (!isComplete(formScheduleType === "once" ? formDate : formStartDate)) return;

    const amount = parseFloat(formAmount) * (formIsIncome ? 1 : -1);

    try {
      if (formScheduleType === "once") {
        // Single item
        const id = generateId();
        await sdk.execute(`
          INSERT INTO plugin_cashflow.scheduled (id, series_id, description, amount, date, currency)
          VALUES (?, NULL, ?, ?, ?, ?)
        `, [id, formDescription, amount, formDate, ownCurrency]);
      } else {
        // Recurring - generate multiple items with same series_id
        const seriesId = generateId();
        let days: string[];

        if (formFrequency === "weekly" || formFrequency === "biweekly") {
          const interval = getIntervalDays(formFrequency);
          days = everyDays(fromDay(formStartDate), interval, formDurationMonths);
        } else {
          // formStartDate is YYYY-MM format
          const [year, month] = formStartDate.split('-').map(Number);
          const interval = getIntervalMonths(formFrequency);
          days = everyMonths(year, month - 1, formDayOfMonth, interval, formDurationMonths);
        }
        for (const day of days) {
          await sdk.execute(`
            INSERT INTO plugin_cashflow.scheduled (id, series_id, description, amount, date, currency)
            VALUES (?, ?, ?, ?, ?, ?)
          `, [generateId(), seriesId, formDescription, amount, day, ownCurrency]);
        }
      }

      await loadItems();
      closeAddModal();
      sdk.toast.success("Added", formDescription);
    } catch (e) {
      sdk.toast.error("Failed to add", e instanceof Error ? e.message : String(e));
    }
  }

  function getIntervalDays(frequency: string): number {
    switch (frequency) {
      case "weekly": return 7;
      case "biweekly": return 14;
      default: return 7;
    }
  }

  function getIntervalMonths(frequency: string): number {
    switch (frequency) {
      case "quarterly": return 3;
      case "annual": return 12;
      default: return 1;
    }
  }

  function getOrdinalSuffix(n: number): string {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return s[(v - 20) % 10] || s[v] || s[0];
  }

  function openEditModal(item: ScheduledItem) {
    editingItem = item;
    formDescription = item.description;
    formAmount = Math.abs(item.amount).toString();
    formIsIncome = item.amount > 0;
    formDate = item.date;
    showEditModal = true;
  }

  function closeEditModal() {
    showEditModal = false;
    editingItem = null;
  }

  async function saveEditedItem() {
    if (!editingItem || !isComplete(formDate)) return;

    const amount = parseFloat(formAmount) * (formIsIncome ? 1 : -1);

    try {
      await sdk.execute(`
        UPDATE plugin_cashflow.scheduled
        SET description = ?, amount = ?, date = ?
        WHERE id = ?
      `, [formDescription, amount, formDate, editingItem.id]);
      await loadItems();
      closeEditModal();
      sdk.toast.success("Updated", formDescription);
    } catch (e) {
      sdk.toast.error("Failed to update", e instanceof Error ? e.message : String(e));
    }
  }

  function askToDelete(item: ScheduledItem, series: boolean) {
    deleting = { item, series: series && item.series_id !== null };
  }

  async function confirmDelete() {
    const chosen = deleting;
    deleting = null;
    closeEditModal();
    containerEl?.focus();
    if (chosen) await deleteItem(chosen.item, chosen.series);
  }

  async function deleteItem(item: ScheduledItem, deleteAll: boolean = false) {
    try {
      if (deleteAll && item.series_id) {
        await sdk.execute(`
          DELETE FROM plugin_cashflow.scheduled
          WHERE series_id = ?
        `, [item.series_id]);
        sdk.toast.success("Deleted series", item.description);
      } else {
        await sdk.execute(`
          DELETE FROM plugin_cashflow.scheduled
          WHERE id = ?
        `, [item.id]);
        sdk.toast.success("Deleted", item.description);
      }
      await loadItems();
    } catch (e) {
      sdk.toast.error("Failed to delete", e instanceof Error ? e.message : String(e));
    }
  }

  interface SeriesInfo {
    seriesId: string;
    description: string;
    amount: number;
    frequency: "weekly" | "biweekly" | "monthly" | "quarterly" | "annual";
    dayOfMonth: number; // For monthly+ frequencies
    lastDate: Date;
    intervalDays: number; // Actual average interval
  }

  async function getSeriesInfo(seriesId: string): Promise<SeriesInfo | null> {
    // Get all items in this series ordered by date
    const seriesItems = items
      .filter(item => item.series_id === seriesId)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    if (seriesItems.length === 0) return null;

    const lastItem = seriesItems[seriesItems.length - 1];

    // Calculate average interval if we have multiple items
    let avgInterval = 30; // default to monthly
    if (seriesItems.length >= 2) {
      const intervals: number[] = [];
      for (let i = 1; i < seriesItems.length; i++) {
        const prev = new Date(seriesItems[i - 1].date);
        const curr = new Date(seriesItems[i].date);
        intervals.push((curr.getTime() - prev.getTime()) / (1000 * 60 * 60 * 24));
      }
      avgInterval = intervals.reduce((sum, i) => sum + i, 0) / intervals.length;
    }

    // Determine frequency based on average interval
    let frequency: SeriesInfo["frequency"];
    if (avgInterval <= 8) frequency = "weekly";
    else if (avgInterval <= 16) frequency = "biweekly";
    else if (avgInterval <= 35) frequency = "monthly";
    else if (avgInterval <= 100) frequency = "quarterly";
    else frequency = "annual";

    // Get day of month from the most common day (for monthly+ frequencies)
    const dayOfMonth = new Date(lastItem.date + 'T00:00:00').getDate();

    return {
      seriesId,
      description: lastItem.description,
      amount: lastItem.amount,
      frequency,
      dayOfMonth: dayOfMonth > 28 ? 0 : dayOfMonth, // Use 0 for "last day"
      lastDate: new Date(lastItem.date + 'T00:00:00'),
      intervalDays: Math.round(avgInterval),
    };
  }

  function openExtendModal() {
    extendDurationMonths = 3;
    showExtendModal = true;
    showEditModal = false;
  }

  function closeExtendModal() {
    showExtendModal = false;
    editingItem = null;
  }

  async function extendSeries() {
    if (!editingItem?.series_id) return;

    const info = await getSeriesInfo(editingItem.series_id);
    if (!info) {
      sdk.toast.error("Could not determine series pattern");
      return;
    }

    try {
      // Start after the last item
      let days: string[];
      if (info.frequency === "weekly" || info.frequency === "biweekly") {
        const start = addDays(info.lastDate, info.intervalDays);
        days = everyDays(start, info.intervalDays, extendDurationMonths);
      } else {
        const interval = getIntervalMonths(info.frequency);
        const month = info.lastDate.getMonth() + interval;
        days = everyMonths(info.lastDate.getFullYear(), month, info.dayOfMonth, interval, extendDurationMonths);
      }
      for (const day of days) {
        await sdk.execute(`
          INSERT INTO plugin_cashflow.scheduled (id, series_id, description, amount, date, currency)
          VALUES (?, ?, ?, ?, ?, ?)
        `, [generateId(), info.seriesId, info.description, info.amount, day, ownCurrency]);
      }
      await loadItems();
      closeExtendModal();
      sdk.toast.success(`Extended ${info.description}`, `Added ${days.length} occurrences`);
    } catch (e) {
      sdk.toast.error("Failed to extend series", e instanceof Error ? e.message : String(e));
    }
  }

  async function setHorizon(months: number) {
    horizonMonths = months;
    const settings = await sdk.settings.get<PluginSettings>() || {};
    settings.horizonMonths = months;
    await sdk.settings.set(settings);
  }

  // Formatting
  function formatCurrency(amount: number): string {
    return sdk.currency.format(amount, currency);
  }

  function formatCurrencyFull(amount: number): string {
    return sdk.currency.format(amount, currency);
  }

  function formatDate(dateStr: string): string {
    return new Date(dateStr + 'T00:00:00').toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
  }

  function formatDateLong(dateStr: string): string {
    return new Date(dateStr + 'T00:00:00').toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  }

  // Chart helper functions
  const CHART_WIDTH = 1000; // Larger viewBox for better precision
  const CHART_HEIGHT = 120;
  const CHART_PADDING = { top: 10, right: 0, bottom: 8, left: 0 };

  function scaleX(date: Date): number {
    const { minDate, maxDate } = chartBounds;
    const range = maxDate.getTime() - minDate.getTime();
    if (range === 0) return 0;
    return ((date.getTime() - minDate.getTime()) / range) * CHART_WIDTH;
  }

  function scaleY(balance: number): number {
    const { minBal, maxBal } = chartBounds;
    const range = maxBal - minBal;
    if (range === 0) return CHART_HEIGHT / 2;
    const y = ((maxBal - balance) / range) * (CHART_HEIGHT - CHART_PADDING.top - CHART_PADDING.bottom);
    return CHART_PADDING.top + y;
  }

  // Steps: between two dates, the balance stays as it is.
  let chartPath = $derived.by(() => {
    if (chartData.length < 2) return '';
    return chartData.map((point, i) => {
      const x = scaleX(new Date(point.date + 'T00:00:00')).toFixed(2);
      const y = scaleY(point.balance).toFixed(2);
      return i === 0 ? `M ${x} ${y}` : `H ${x} V ${y}`;
    }).join(' ');
  });

  let chartAreaPath = $derived.by(() => {
    if (chartData.length < 2) return '';
    const [firstX, lastX] = [chartData[0], chartData[chartData.length - 1]].map(p => scaleX(new Date(p.date + 'T00:00:00')));
    const bottomY = CHART_HEIGHT - CHART_PADDING.bottom;

    return `${chartPath} L ${lastX.toFixed(2)} ${bottomY} L ${firstX.toFixed(2)} ${bottomY} Z`;
  });

  let zeroLineY = $derived(scaleY(0));

  // Hover state for chart
  let hoverIndex = $state<number | null>(null);
  let chartContainerEl = $state<HTMLDivElement | null>(null);

  let hoveredPoint = $derived(hoverIndex !== null ? chartData[hoverIndex] : null);

  function handleChartMouseMove(e: MouseEvent) {
    if (!chartContainerEl || chartData.length < 2) {
      hoverIndex = null;
      return;
    }

    const rect = chartContainerEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const xPercent = (x / rect.width) * 100;

    // Find closest point
    let closestIndex = 0;
    let closestDist = Infinity;

    for (let i = 0; i < chartData.length; i++) {
      const pointX = scaleX(new Date(chartData[i].date + 'T00:00:00'));
      const pointXPercent = (pointX / CHART_WIDTH) * 100;
      const dist = Math.abs(pointXPercent - xPercent);
      if (dist < closestDist) {
        closestDist = dist;
        closestIndex = i;
      }
    }

    hoverIndex = closestIndex;
  }

  function handleChartMouseLeave() {
    hoverIndex = null;
  }

  // Keyboard navigation
  function handleKeyDown(e: KeyboardEvent) {
    if (showAddModal || showEditModal || showExtendModal || deleting) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return; // Those belong to the app

    switch (e.key) {
      case "j":
      case "ArrowDown":
        e.preventDefault();
        cursorIndex = Math.min(cursorIndex + 1, projectedItems.length - 1);
        break;
      case "k":
      case "ArrowUp":
        e.preventDefault();
        cursorIndex = Math.max(cursorIndex - 1, 0);
        break;
      case "a":
        e.preventDefault();
        openAddModal();
        break;
      case "Enter":
      case "e":
        if (selectedItem) {
          e.preventDefault();
          openEditModal(selectedItem);
        }
        break;
      case "d":
      case "D":
      case "Backspace":
        if (selectedItem) {
          e.preventDefault();
          askToDelete(selectedItem, e.shiftKey);
        }
        break;
    }
  }

  // Keep cursor in bounds
  $effect(() => {
    if (cursorIndex >= projectedItems.length) {
      cursorIndex = Math.max(0, projectedItems.length - 1);
    }
  });
</script>

<div
  class="cashflow-view"
  bind:this={containerEl}
  onkeydown={handleKeyDown}
  tabindex="-1"
  role="application"
>
  <!-- Header -->
  <header class="header">
    <div class="title-row">
      <h1 class="title">Cash Flow</h1>
      <CurrencyTabs {currencies} current={currency} onchoose={chooseCurrency} />
    </div>

    <!-- Account Selector -->
    <div class="account-selector">
      <span class="account-label">Accounts:</span>
      {#each accounts as account}
        <button
          class="account-chip"
          class:selected={selectedAccountIds.has(account.id)}
          onclick={() => toggleAccount(account.id)}
        >
          {account.name}
        </button>
      {/each}
    </div>
  </header>

  <!-- Summary Cards -->
  {#if !isLoading}
    <div class="summary-cards">
      <div class="summary-card">
        <span class="card-label">Current</span>
        <span class="card-value">{formatCurrency(startingBalance)}</span>
      </div>
      <div class="summary-card">
        <span class="card-label">Lowest</span>
        <span class="card-value" class:danger={lowestBalance < 0}>
          {formatCurrency(lowestBalance)}
        </span>
      </div>
      <div class="summary-card">
        <span class="card-label">After {horizonMonths}mo</span>
        <span class="card-value">{formatCurrency(endingBalance)}</span>
      </div>
      <div class="summary-card">
        <span class="card-label">Income</span>
        <span class="card-value positive">{totalIncome > 0 ? "+" : ""}{formatCurrency(totalIncome)}</span>
      </div>
      <div class="summary-card">
        <span class="card-label">Expenses</span>
        <span class="card-value negative">{formatCurrency(totalExpenses > 0 ? -totalExpenses : 0)}</span>
      </div>
      <div class="horizon-selector">
        <button class:active={horizonMonths === 3} onclick={() => setHorizon(3)}>3mo</button>
        <button class:active={horizonMonths === 6} onclick={() => setHorizon(6)}>6mo</button>
        <button class:active={horizonMonths === 12} onclick={() => setHorizon(12)}>1yr</button>
      </div>
      <button class="add-btn" onclick={() => openAddModal()}>+ Add</button>
    </div>

    <!-- Balance Projection Chart -->
    {#if projectedItems.length > 0}
      <div class="chart-section">
        <div class="chart-label">BALANCE PROJECTION</div>
        <div
          class="chart-wrapper"
          bind:this={chartContainerEl}
          onmousemove={handleChartMouseMove}
          onmouseleave={handleChartMouseLeave}
          role="img"
          aria-label="Balance projection chart"
        >
          <svg
            class="chart"
            viewBox="0 0 {CHART_WIDTH} {CHART_HEIGHT}"
            preserveAspectRatio="none"
          >
            <!-- Danger zone (below zero) -->
            {#if chartBounds.minBal < 0}
              <rect
                x="0"
                y={zeroLineY}
                width={CHART_WIDTH}
                height={CHART_HEIGHT - CHART_PADDING.bottom - zeroLineY}
                class="danger-zone"
              />
            {/if}

            <!-- Zero line -->
            {#if chartBounds.minBal < 0 || chartBounds.maxBal > 0}
              <line
                x1="0"
                y1={zeroLineY}
                x2={CHART_WIDTH}
                y2={zeroLineY}
                class="zero-line"
              />
            {/if}

            <!-- Area fill -->
            <path d={chartAreaPath} class="chart-area" />

            <!-- Line -->
            <path d={chartPath} class="chart-line" />

            <!-- Hover vertical line -->
            {#if hoveredPoint}
              {@const hx = scaleX(new Date(hoveredPoint.date + 'T00:00:00'))}
              {@const hy = scaleY(hoveredPoint.balance)}
              <line
                x1={hx}
                y1={CHART_PADDING.top}
                x2={hx}
                y2={CHART_HEIGHT - CHART_PADDING.bottom}
                class="hover-line"
              />
              <circle
                cx={hx}
                cy={hy}
                r="5"
                class="hover-point"
              />
            {/if}
          </svg>

          <!-- Tooltip -->
          {#if hoveredPoint}
            {@const hxPercent = (scaleX(new Date(hoveredPoint.date + 'T00:00:00')) / CHART_WIDTH) * 100}
            <div
              class="chart-tooltip"
              style="left: {hxPercent}%"
              class:flip-left={hxPercent > 75}
              class:flip-right={hxPercent < 25}
            >
              <div class="tooltip-value" class:danger={hoveredPoint.balance < 0}>
                {formatCurrency(hoveredPoint.balance)}
              </div>
              <div class="tooltip-label">{formatDate(hoveredPoint.date)} · {hoveredPoint.label}</div>
            </div>
          {/if}

          <!-- X-axis labels -->
          <div class="chart-x-labels">
            <span class="x-label first">Today</span>
            <span class="x-label last">{formatDate(chartData[chartData.length - 1].date)}</span>
          </div>
        </div>
      </div>
    {/if}
  {/if}

  <!-- Main Content -->
  <div class="main-content">
    {#if isLoading}
      <div class="loading">
        <div class="spinner"></div>
        <span>Loading...</span>
      </div>
    {:else if projectedItems.length === 0}
      <div class="empty">
        <p class="empty-title">No scheduled items</p>
        <p class="empty-hint">Add your expected income and expenses to see your cash flow projection.</p>
        <button class="empty-add-btn" onclick={() => openAddModal()}>+ Add First Item</button>
      </div>
    {:else}
      <div class="projection-table">
        <div class="table-header">
          <span>Date</span>
          <span>Description</span>
          <span>Amount</span>
          <span>Balance</span>
        </div>
        <div class="table-body">
          {#each projectedItems as item, i}
            <div
              class="table-row"
              class:selected={i === cursorIndex}
              class:income={item.amount > 0}
              class:series={item.series_id !== null}
              onclick={() => cursorIndex = i}
              ondblclick={() => openEditModal(item)}
              role="button"
              tabindex="0"
            >
              <span class="col-date">{formatDateLong(item.date)}</span>
              <span class="col-desc">
                {item.description}
                {#if item.series_id}
                  <span class="series-badge">recurring</span>
                {/if}
              </span>
              <span class="col-amount" class:positive={item.amount > 0}>
                {item.amount > 0 ? '+' : ''}{formatCurrencyFull(item.amount)}
              </span>
              <span class="col-balance" class:danger={item.running_balance < 0}>
                {formatCurrency(item.running_balance)}
              </span>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <!-- Keyboard Hints -->
  <footer class="keyboard-hints">
    <span class="hint"><kbd>j</kbd><kbd>k</kbd> navigate</span>
    <span class="hint"><kbd>a</kbd> add</span>
    <span class="hint"><kbd>e</kbd> edit</span>
    <span class="hint"><kbd>d</kbd> delete</span>
    <span class="hint"><kbd>⇧d</kbd> delete series</span>
  </footer>
</div>

<!-- Add Modal -->
{#if showAddModal}
  <div class="modal-backdrop" onclick={closeAddModal} role="dialog">
    <div class="modal" onclick={(e) => e.stopPropagation()} role="document">
      <div class="modal-header">
        <h2>Add Scheduled Item</h2>
        <button class="modal-close" onclick={closeAddModal}>×</button>
      </div>

      <!-- Suggestions -->
      {#if suggestions.length > 0}
        <div class="suggestions-section">
          <h3 class="suggestions-title">Start from detected pattern:</h3>
          <div class="suggestions-list">
            {#each suggestions.slice(0, 8) as suggestion}
              <button class="suggestion-item" onclick={() => openAddModal(suggestion)}>
                <span class="suggestion-desc">{suggestion.description}</span>
                <span class="suggestion-amount" class:positive={suggestion.amount > 0}>
                  {suggestion.amount > 0 ? '+' : ''}{formatCurrencyFull(suggestion.amount)}
                </span>
                <span class="suggestion-freq">~{suggestion.frequency}</span>
              </button>
            {/each}
          </div>
        </div>
      {/if}

      <div class="modal-form">
        <div class="form-group">
          <label>Description</label>
          <input type="text" bind:value={formDescription} placeholder="e.g., Rent, Paycheck" />
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Amount</label>
            <input type="number" bind:value={formAmount} placeholder="0.00" step="0.01" />
          </div>
          <div class="form-group type-toggle">
            <label>Type</label>
            <div class="toggle-buttons">
              <button class:active={!formIsIncome} onclick={() => formIsIncome = false}>Expense</button>
              <button class:active={formIsIncome} onclick={() => formIsIncome = true}>Income</button>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label>Schedule</label>
          <div class="toggle-buttons">
            <button class:active={formScheduleType === "once"} onclick={() => formScheduleType = "once"}>
              One-time
            </button>
            <button class:active={formScheduleType === "recurring"} onclick={() => formScheduleType = "recurring"}>
              Recurring
            </button>
          </div>
        </div>

        {#if formScheduleType === "once"}
          <div class="form-group">
            <label>Date</label>
            <input type="date" bind:value={formDate} />
          </div>
        {:else}
          <div class="form-group">
            <label>Frequency</label>
            <select bind:value={formFrequency}>
              <option value="weekly">Weekly</option>
              <option value="biweekly">Every 2 weeks</option>
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="annual">Annually</option>
            </select>
          </div>

          {#if formFrequency === "weekly" || formFrequency === "biweekly"}
            <div class="form-group">
              <label>Starting</label>
              <input type="date" bind:value={formStartDate} />
            </div>
          {:else}
            <div class="form-row">
              <div class="form-group">
                <label>Day of month</label>
                <select bind:value={formDayOfMonth}>
                  {#each Array.from({length: 28}, (_, i) => i + 1) as day}
                    <option value={day}>{day}{getOrdinalSuffix(day)}</option>
                  {/each}
                  <option value={0}>Last day</option>
                </select>
              </div>
              <div class="form-group">
                <label>Starting month</label>
                <input type="month" bind:value={formStartDate} />
              </div>
            </div>
          {/if}

          <div class="form-group">
            <label>Generate for</label>
            <select bind:value={formDurationMonths}>
              <option value={3}>3 months</option>
              <option value={6}>6 months</option>
              <option value={12}>1 year</option>
            </select>
          </div>
        {/if}
      </div>

      <div class="modal-footer">
        <button class="btn secondary" onclick={closeAddModal}>Cancel</button>
        <button class="btn primary" onclick={saveNewItem}>Add</button>
      </div>
    </div>
  </div>
{/if}

<!-- Edit Modal -->
{#if showEditModal && editingItem}
  <div class="modal-backdrop" onclick={closeEditModal} role="dialog">
    <div class="modal" onclick={(e) => e.stopPropagation()} role="document">
      <div class="modal-header">
        <h2>Edit Item</h2>
        <button class="modal-close" onclick={closeEditModal}>×</button>
      </div>

      <div class="modal-form">
        <div class="form-group">
          <label>Description</label>
          <input type="text" bind:value={formDescription} />
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Amount</label>
            <input type="number" bind:value={formAmount} step="0.01" />
          </div>
          <div class="form-group type-toggle">
            <label>Type</label>
            <div class="toggle-buttons">
              <button class:active={!formIsIncome} onclick={() => formIsIncome = false}>Expense</button>
              <button class:active={formIsIncome} onclick={() => formIsIncome = true}>Income</button>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label>Date</label>
          <input type="date" bind:value={formDate} />
        </div>

        {#if editingItem.series_id}
          <div class="series-note">
            <span class="series-note-text">Part of a recurring series. Editing only affects this instance.</span>
            <div class="series-actions">
              <button class="link-btn" onclick={openExtendModal}>Extend series</button>
              <span class="separator">·</span>
              <button class="link-btn danger-link" onclick={() => askToDelete(editingItem!, true)}>Delete series</button>
            </div>
          </div>
        {/if}
      </div>

      <div class="modal-footer">
        <button class="btn danger" onclick={() => askToDelete(editingItem!, false)}>
          Delete
        </button>
        <div class="footer-spacer"></div>
        <button class="btn secondary" onclick={closeEditModal}>Cancel</button>
        <button class="btn primary" onclick={saveEditedItem}>Save</button>
      </div>
    </div>
  </div>
{/if}

<!-- Extend Series Modal -->
{#if showExtendModal && editingItem?.series_id}
  <div class="modal-backdrop" onclick={closeExtendModal} role="dialog">
    <div class="modal modal-small" onclick={(e) => e.stopPropagation()} role="document">
      <div class="modal-header">
        <h2>Extend Series</h2>
        <button class="modal-close" onclick={closeExtendModal}>×</button>
      </div>

      <div class="modal-form">
        <p class="extend-info">
          Extend "<strong>{editingItem.description}</strong>" by adding more occurrences after the current series ends.
        </p>

        <div class="form-group">
          <label>Add occurrences for</label>
          <select bind:value={extendDurationMonths}>
            <option value={1}>1 month</option>
            <option value={3}>3 months</option>
            <option value={6}>6 months</option>
            <option value={12}>1 year</option>
          </select>
        </div>
      </div>

      <div class="modal-footer">
        <button class="btn secondary" onclick={closeExtendModal}>Cancel</button>
        <button class="btn primary" onclick={extendSeries}>Extend</button>
      </div>
    </div>
  </div>
{/if}

{#if deleting}
  {@const { item, series } = deleting}
  <Ask
    title={series ? "Delete the whole series?" : "Delete this item?"}
    message={series
      ? `All ${items.filter(i => i.series_id === item.series_id).length} times "${item.description}" is planned will be gone, also those in the past.`
      : `"${item.description}" on ${formatDateLong(item.date)} will be gone.${item.series_id ? " The rest of the series stays." : ""}`}
    action="Delete"
    onyes={confirmDelete}
    onno={() => { deleting = null; if (!showEditModal) containerEl?.focus(); }}
  />
{/if}

<style>
  .cashflow-view {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--bg-primary);
    color: var(--text-primary);
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    outline: none;
  }

  /* Header */
  .header {
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-primary);
  }

  .title-row {
    display: flex;
    align-items: center;
    gap: var(--spacing-md, 12px);
  }

  .title {
    font-size: 16px;
    font-weight: 600;
    margin: 0;
  }

  .header-spacer, .footer-spacer {
    flex: 1;
  }

  .add-btn {
    padding: 6px 14px;
    background: var(--accent-primary);
    color: var(--on-accent, white);
    border: none;
    border-radius: 6px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }

  .add-btn:hover {
    opacity: 0.9;
  }

  /* Account Selector */
  .account-selector {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm, 8px);
    margin-top: var(--spacing-sm, 8px);
    flex-wrap: wrap;
  }

  .account-label {
    font-size: 12px;
    color: var(--text-muted);
  }

  .account-chip {
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
    font-family: inherit;
    padding: 4px 10px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--text-secondary);
    cursor: pointer;
  }

  .account-chip:hover {
    border-color: var(--text-muted);
  }

  .account-chip.selected {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: var(--on-accent, white);
  }

  .balance-display {
    margin-left: auto;
    font-size: 13px;
    color: var(--text-secondary);
  }

  .balance-display strong {
    color: var(--text-primary);
    font-family: var(--font-mono, monospace);
  }

  /* Summary Cards */
  .summary-cards {
    display: flex;
    align-items: center;
    gap: var(--spacing-md, 12px);
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-primary);
    overflow-x: auto;
  }

  .summary-card {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--spacing-sm, 8px) var(--spacing-md, 12px);
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    min-width: 90px;
  }

  .card-label {
    font-size: 10px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .card-value {
    font-size: 16px;
    font-weight: 600;
    font-family: var(--font-mono, monospace);
    color: var(--text-primary);
  }

  .card-value.positive { color: var(--accent-success, #3fb950); }
  .card-value.negative { color: var(--accent-danger, #f85149); }
  .card-value.danger { color: var(--accent-danger, #f85149); }

  .horizon-selector {
    display: flex;
    gap: 4px;
    margin-left: auto;
  }

  .horizon-selector button {
    padding: 4px 10px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    font-size: 11px;
    color: var(--text-secondary);
    cursor: pointer;
  }

  .horizon-selector button:hover {
    background: var(--bg-secondary);
  }

  .horizon-selector button.active {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: var(--on-accent, white);
  }

  /* Chart Section */
  .chart-section {
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-primary);
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
  }

  .chart-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: var(--spacing-sm, 8px);
  }

  .chart-wrapper {
    position: relative;
    cursor: crosshair;
  }

  .chart {
    display: block;
    width: 100%;
    height: 120px;
    overflow: visible;
  }

  .danger-zone {
    fill: color-mix(in srgb, var(--accent-danger) 8%, transparent);
  }

  .zero-line {
    stroke: var(--border-primary);
    stroke-width: 1;
    stroke-dasharray: 4 2;
    opacity: 0.5;
  }

  .chart-area {
    fill: var(--accent-primary, #58a6ff);
    opacity: 0.15;
  }

  .chart-line {
    fill: none;
    stroke: var(--accent-primary, #58a6ff);
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .hover-line {
    stroke: var(--text-muted);
    stroke-width: 1;
    stroke-dasharray: 2 2;
    opacity: 0.5;
  }

  .hover-point {
    fill: var(--accent-primary, #58a6ff);
    stroke: var(--bg-primary);
    stroke-width: 2;
  }

  .chart-tooltip {
    position: absolute;
    top: 0;
    transform: translateX(-50%);
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    padding: 4px 8px;
    pointer-events: none;
    z-index: 10;
    white-space: nowrap;
  }

  .chart-tooltip.flip-left {
    transform: translateX(-90%);
  }

  .chart-tooltip.flip-right {
    transform: translateX(-10%);
  }

  .tooltip-value {
    font-size: 13px;
    font-weight: 600;
    font-family: var(--font-mono, monospace);
    color: var(--text-primary);
  }

  .tooltip-value.danger {
    color: var(--accent-danger, #f85149);
  }

  .tooltip-label {
    font-size: 10px;
    color: var(--text-muted);
  }

  .chart-x-labels {
    display: flex;
    justify-content: space-between;
    margin-top: 4px;
  }

  .x-label {
    font-size: 10px;
    color: var(--text-muted);
  }

  .x-label.last {
    font-weight: 500;
    color: var(--text-secondary);
  }

  /* Main Content */
  .main-content {
    flex: 1;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .loading, .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
    gap: var(--spacing-md, 12px);
  }

  .spinner {
    width: 24px;
    height: 24px;
    border: 2px solid var(--border-primary);
    border-top-color: var(--accent-primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .empty-title {
    font-size: 16px;
    font-weight: 500;
    color: var(--text-primary);
    margin: 0;
  }

  .empty-hint {
    font-size: 13px;
    margin: 0;
    text-align: center;
    max-width: 300px;
  }

  .empty-add-btn {
    margin-top: var(--spacing-md, 12px);
    padding: 10px 20px;
    background: var(--accent-primary);
    color: var(--on-accent, white);
    border: none;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
  }

  /* Projection Table */
  .projection-table {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .table-header {
    display: grid;
    grid-template-columns: 100px 1fr 120px 100px;
    gap: var(--spacing-md, 12px);
    padding: var(--spacing-sm, 8px) var(--spacing-lg, 16px);
    background: var(--bg-secondary);
    border-bottom: 2px solid var(--border-primary);
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .table-header span:nth-child(3),
  .table-header span:nth-child(4) {
    text-align: right;
  }

  .table-body {
    flex: 1;
    overflow-y: auto;
  }

  .table-row {
    display: grid;
    grid-template-columns: 100px 1fr 120px 100px;
    gap: var(--spacing-md, 12px);
    padding: var(--spacing-sm, 8px) var(--spacing-lg, 16px);
    border-bottom: 1px solid var(--border-primary);
    font-size: 13px;
    cursor: pointer;
  }

  .table-row:hover {
    background: var(--bg-secondary);
  }

  .table-row.selected {
    background: var(--bg-active, color-mix(in srgb, var(--accent-primary) 10%, transparent));
    border-left: 2px solid var(--accent-primary, #58a6ff);
    padding-left: calc(var(--spacing-lg, 16px) - 2px);
  }

  .col-date {
    color: var(--text-muted);
    font-size: 12px;
  }

  .col-desc {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm, 8px);
    color: var(--text-primary);
    font-weight: 500;
  }

  .series-badge {
    font-size: 9px;
    padding: 2px 6px;
    background: var(--bg-tertiary);
    color: var(--text-muted);
    border-radius: 3px;
    text-transform: uppercase;
  }

  .col-amount {
    text-align: right;
    font-family: var(--font-mono, monospace);
    color: var(--accent-danger, #f85149);
  }

  .col-amount.positive {
    color: var(--accent-success, #3fb950);
  }

  .col-balance {
    text-align: right;
    font-family: var(--font-mono, monospace);
    font-weight: 600;
  }

  .col-balance.danger {
    color: var(--accent-danger, #f85149);
  }

  /* Keyboard Hints */
  .keyboard-hints {
    display: flex;
    align-items: center;
    gap: var(--spacing-lg, 16px);
    padding: var(--spacing-sm, 8px) var(--spacing-md, 12px);
    background: var(--bg-secondary);
    border-top: 1px solid var(--border-primary);
    font-size: 11px;
    color: var(--text-muted);
  }

  .hint {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .hint kbd {
    display: inline-block;
    padding: 2px 5px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 3px;
    font-family: var(--font-mono, monospace);
    font-size: 10px;
  }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
  }

  .modal {
    background: var(--bg-secondary);
    border: 1px solid var(--border-primary);
    border-radius: 8px;
    width: 500px;
    max-width: 95vw;
    max-height: 85vh;
    overflow-y: auto;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
    border-bottom: 1px solid var(--border-primary);
  }

  .modal-header h2 {
    font-size: 16px;
    font-weight: 600;
    margin: 0;
  }

  .modal-close {
    background: none;
    border: none;
    font-size: 24px;
    color: var(--text-muted);
    cursor: pointer;
    line-height: 1;
  }

  .modal-close:hover {
    color: var(--text-primary);
  }

  /* Suggestions */
  .suggestions-section {
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
    border-bottom: 1px solid var(--border-primary);
  }

  .suggestions-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-muted);
    margin: 0 0 var(--spacing-sm, 8px) 0;
  }

  .suggestions-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 200px;
    overflow-y: auto;
  }

  .suggestion-item {
    display: grid;
    grid-template-columns: 1fr auto auto;
    gap: var(--spacing-md, 12px);
    padding: var(--spacing-sm, 8px);
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
    text-align: left;
  }

  .suggestion-item:hover {
    border-color: var(--accent-primary);
  }

  .suggestion-desc {
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .suggestion-amount {
    font-family: var(--font-mono, monospace);
    color: var(--accent-danger, #f85149);
  }

  .suggestion-amount.positive {
    color: var(--accent-success, #3fb950);
  }

  .suggestion-freq {
    color: var(--text-muted);
  }

  /* Form */
  .modal-form {
    padding: var(--spacing-lg, 16px);
  }

  .form-group {
    margin-bottom: var(--spacing-md, 12px);
  }

  .form-group label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
    margin-bottom: 4px;
  }

  .form-group input {
    width: 100%;
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
  }

  .form-group select {
    width: 100%;
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
    appearance: none;
    -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%239ca3af' d='M2 4l4 4 4-4'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 8px center;
    padding-right: 28px;
    cursor: pointer;
  }

  .form-group select option {
    background: var(--bg-secondary);
    color: var(--text-primary);
    padding: 8px;
  }

  .form-group input:focus,
  .form-group select:focus {
    outline: none;
    border-color: var(--accent-primary);
  }

  .form-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--spacing-md, 12px);
  }

  .toggle-buttons {
    display: flex;
    gap: 4px;
  }

  .toggle-buttons button {
    flex: 1;
    padding: 8px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    font-size: 12px;
    color: var(--text-secondary);
    cursor: pointer;
  }

  .toggle-buttons button:hover {
    background: var(--bg-secondary);
  }

  .toggle-buttons button.active {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: var(--on-accent, white);
  }

  .series-note {
    font-size: 12px;
    color: var(--text-muted);
    background: var(--bg-tertiary);
    padding: var(--spacing-sm, 8px) var(--spacing-md, 12px);
    border-radius: 4px;
    margin: 0;
  }

  .series-note-text {
    display: block;
    margin-bottom: 6px;
  }

  .series-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .link-btn {
    background: none;
    border: none;
    padding: 0;
    font-size: 12px;
    color: var(--accent-primary);
    cursor: pointer;
    text-decoration: none;
  }

  .link-btn:hover {
    text-decoration: underline;
  }

  .link-btn.danger-link {
    color: var(--accent-danger, #f85149);
  }

  .separator {
    color: var(--text-muted);
  }

  /* Modal Footer */
  .modal-footer {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm, 8px);
    padding: var(--spacing-md, 12px) var(--spacing-lg, 16px);
    border-top: 1px solid var(--border-primary);
  }

  .btn {
    padding: 8px 16px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    border: none;
  }

  .btn.primary {
    background: var(--accent-primary);
    color: var(--on-accent, white);
  }

  .btn.primary:hover {
    opacity: 0.9;
  }

  .btn.secondary {
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    color: var(--text-primary);
  }

  .btn.secondary:hover {
    background: var(--bg-primary);
  }

  .btn.danger {
    background: var(--accent-danger, #f85149);
    color: var(--on-danger, white);
  }

  .btn.danger-outline {
    background: transparent;
    border: 1px solid var(--accent-danger, #f85149);
    color: var(--accent-danger, #f85149);
  }

  .btn.danger-outline:hover {
    background: color-mix(in srgb, var(--accent-danger) 10%, transparent);
  }

  /* Small Modal */
  .modal-small {
    width: 380px;
  }

  .extend-info {
    font-size: 13px;
    color: var(--text-secondary);
    margin: 0 0 var(--spacing-md, 12px) 0;
    line-height: 1.5;
  }

  .extend-info strong {
    color: var(--text-primary);
  }
</style>
