import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const POLL_INTERVAL_MS = 2000;
const FULL_SYNC_EVERY_TICKS = 15;
const MAX_LOCAL_MESSAGES = 200;
const SEARCH_DEBOUNCE_MS = 250;
const TASK_COLUMNS = [
  { status: 'todo', label: '待办' },
  { status: 'in_progress', label: '进行中' },
  { status: 'blocked', label: '已阻塞' },
  { status: 'done', label: '已完成' },
];
const ROLE_PRESETS = ['后端开发', '前端界面', '架构审查', '测试验收', '问题排查', '主控协调'];
const CLI_SQUAD_PRESETS = {
  single: {
    label: '👤 单个 CLI 终端',
    hint: '',
    workers: null,
  },
  dev_review: {
    label: '⚡ 双人组：开发 + 独立审查',
    hint: '将同时拉起 2 个 CLI 终端：「后端开发」+「代码审查」（共享同工作区与频道，支持自动互相 @ 唤醒）',
    workers: [
      {
        alias: '后端开发',
        defaultPrompt: '负责目标需求的核心实现与自测，完成后请通过 sync_publish @代码审查 进行独立交叉审查。',
        promptPrefix: '负责核心代码实现与自测（完成后请 @代码审查 审查）：',
      },
      {
        alias: '代码审查',
        defaultPrompt: '负责独立代码审查、边界排查与安全回归检查，等待 @后端开发 完成后自动唤醒审查。',
        promptPrefix: '负责独立代码审查与边界验证（配合 @后端开发）：',
      },
    ],
  },
  fe_be: {
    label: '⚡ 双人组：前端 + 后端联调',
    hint: '将同时拉起 2 个 CLI 终端：「前端界面」+「后端开发」（自动加入同频道，支持契约对齐与联调互唤）',
    workers: [
      {
        alias: '前端界面',
        defaultPrompt: '负责前端界面实现与接口联调，开发前请与 @后端开发 对齐接口契约并遵守文件锁规则。',
        promptPrefix: '负责前端界面实现与接口联调（对齐 @后端开发）：',
      },
      {
        alias: '后端开发',
        defaultPrompt: '负责后端接口实现与联调支持，请及时向 @前端界面 同步接口字段与错误码契约。',
        promptPrefix: '负责后端接口实现与联调支持（同步给 @前端界面）：',
      },
    ],
  },
};
const QUICK_CHIP_TEMPLATES = {
  progress: {
    text: '请同步当前进度、已完成项以及是否存在阻塞？',
    requireAck: true,
  },
  review: {
    text: '请帮忙对本次改动做一次独立交叉审查，重点检查边界条件与回归风险。',
    requireAck: true,
  },
  contract: {
    text: '请对齐接口字段、参数类型与错误码契约，确认一致后再并行开发。',
    requireAck: true,
  },
  lock: {
    text: '修改共享目录前请先调用 sync_lock 独占锁定对应路径，避免多人编辑冲突。',
    requireAck: false,
  },
  verify: {
    text: '改造已完成，请协助执行完整构建与测试验收并反馈结果。',
    requireAck: true,
  },
};
const PLAYBOOK_LABELS = {
  coder_reviewer: '实现 + 独立审查',
  api_contract: '接口契约对齐与联调',
  bug_triage: '问题定界与修复会诊',
  safe_refactor: '防冲突重构分工',
};
const STANDBY_WATCH_PROMPT =
  '请读取未读同步消息并开启 session-sync 后台值守模式（cli.mjs watch），收到新调度后自动处理并回复';

const toggleAuxPaneResultSchema = {
  '~standard': {
    version: 1,
    vendor: 'session-sync',
    validate(value) {
      return { value: value && typeof value === 'object' ? value : {} };
    },
  },
};

const state = {
  connected: false,
  hasInitialSnapshot: false,
  hostCapabilities: null,
  autoRefresh: true,
  polling: false,
  pendingRefresh: null,
  manualRefreshInFlight: false,
  pollTick: 0,
  snapshotEpoch: 0,
  latestSeq: 0,
  dbPath: '',
  serverTime: 0,
  channels: [],
  sessions: [],
  messages: [],
  seenSeqs: new Set(),
  unreadByChannel: new Map(),
  topics: [],
  unreadByTopic: new Map(),
  locks: [],
  tasks: [],
  activeCliJobs: [],
  cliEnv: null,
  cliEnvLoading: false,
  cliSpawnPreset: 'single',
  cliImportSessions: [],
  cliImportLoading: false,
  cliImportingIds: new Set(),
  cliConsoleSessionId: null,
  cliConsoleEvents: [],
  cliConsoleSession: null,
  cliConsoleTimer: null,
  cliConsoleLoading: false,
  cliConsoleSending: false,
  cliConsoleConfiguring: false,
  uiPrefs: {
    onboardingDismissed: false,
    collapseFileEdits: true,
    hideBlankIdleSessions: false,
    fxEnabled: true,
  },
  animatedSessionIds: new Set(),
  animatedMsgSeqs: new Set(),
  hasSeededAnimatedMsgs: false,
  onboardingForcedOpen: false,
  cheatsheetExpanded: false,
  expandedFoldKeys: new Set(),
  selectedPlaybookId: 'coder_reviewer',
  wakeupTargetSessionId: null,
  draggingTaskId: null,
  pendingLockWorkspace: '',
  taskStatusFilter: 'all',
  selectedChannel: '__all__',
  requestedChannel: null,
  channelSubView: 'messages',
  selectedTopicId: null,
  topicStatusFilter: 'open',
  resolveBarOpen: false,
  topicActionInFlight: false,
  kindFilter: 'all',
  onlineOnly: false,
  searchQuery: '',
  searchResult: null,
  searchTimer: null,
  searchEpoch: 0,
  sessionsExpanded: false,
  selectedSessionId: null,
  editingSessionId: null,
  editingAliasDraft: '',
  renamingInFlight: false,
  composerChannel: 'global',
  composerChannelTouched: false,
  composerTarget: '',
  composerPriority: 'normal',
  composerRequireAck: false,
  sendingInFlight: false,
  clearConfirmChannel: null,
  clearConfirmTopicId: null,
  clearInFlight: false,
  stoppingWatchIds: new Set(),
  stoppingJobIds: new Set(),
  stoppingCliIds: new Set(),
  configuringCliIds: new Set(),
  releasingLockIds: new Set(),
  updatingTaskIds: new Set(),
  deletingTaskIds: new Set(),
  ackingSeqs: new Set(),
  membersModalContext: null,
  modalSubmitInFlight: false,
  bannerText: '',
};

const els = {
  appShell: document.getElementById('app'),
  fxBgCanvas: document.getElementById('fx-bg-canvas'),
  fxBurstCanvas: document.getElementById('fx-burst-canvas'),
  surfaceModeBadge: document.getElementById('surface-mode-badge'),
  livePill: document.getElementById('live-pill'),
  livePillText: document.getElementById('live-pill-text'),
  summaryBadge: document.getElementById('summary-badge'),
  btnToggleFx: document.getElementById('btn-toggle-fx'),
  btnAutoRefresh: document.getElementById('btn-auto-refresh'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnOpenCliSpawn: document.getElementById('btn-open-cli-spawn'),
  btnOpenCliImport: document.getElementById('btn-open-cli-import'),
  btnOpenPlaybooks: document.getElementById('btn-open-playbooks'),
  btnOpenGuide: document.getElementById('btn-open-guide'),
  channelTabs: document.getElementById('channel-tabs'),
  btnNewChannel: document.getElementById('btn-new-channel'),
  searchInput: document.getElementById('search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  statusBanner: document.getElementById('status-banner'),
  sessionsPanel: document.querySelector('.sessions-panel'),
  sessionsCount: document.getElementById('sessions-count'),
  btnPanelSpawnCli: document.getElementById('btn-panel-spawn-cli'),
  btnHideBlankIdle: document.getElementById('btn-hide-blank-idle'),
  btnOnlineOnly: document.getElementById('btn-online-only'),
  btnToggleSessions: document.getElementById('btn-toggle-sessions'),
  sessionsList: document.getElementById('sessions-list'),
  sessionDetailDrawer: document.getElementById('session-detail-drawer'),
  messagesCount: document.getElementById('messages-count'),
  sessionFilterChip: document.getElementById('session-filter-chip'),
  sessionFilterText: document.getElementById('session-filter-text'),
  btnClearSessionFilter: document.getElementById('btn-clear-session-filter'),
  kindFilterGroup: document.getElementById('kind-filter-group'),
  btnFoldEdits: document.getElementById('btn-fold-edits'),
  timelineMeta: document.getElementById('timeline-meta'),
  onboardingCard: document.getElementById('onboarding-card'),
  btnDismissOnboarding: document.getElementById('btn-dismiss-onboarding'),
  onboardingLiveDiag: document.getElementById('onboarding-live-diag'),
  btnOnboardingSpawnCli: document.getElementById('btn-onboarding-spawn-cli'),
  btnOnboardingPlaybook: document.getElementById('btn-onboarding-playbook'),
  btnOnboardingImportCli: document.getElementById('btn-onboarding-import-cli'),
  btnToggleCheatsheet: document.getElementById('btn-toggle-cheatsheet'),
  onboardingCheatsheetBody: document.getElementById('onboarding-cheatsheet-body'),
  channelContextBar: document.getElementById('channel-context-bar'),
  tabViewMessages: document.getElementById('tab-view-messages'),
  tabViewTopics: document.getElementById('tab-view-topics'),
  topicsTabCount: document.getElementById('topics-tab-count'),
  tabViewTasks: document.getElementById('tab-view-tasks'),
  tasksTabCount: document.getElementById('tasks-tab-count'),
  tabViewLocks: document.getElementById('tab-view-locks'),
  locksTabCount: document.getElementById('locks-tab-count'),
  channelDescText: document.getElementById('channel-desc-text'),
  btnManageChannelMembers: document.getElementById('btn-manage-channel-members'),
  btnNewTopic: document.getElementById('btn-new-topic'),
  btnNewTask: document.getElementById('btn-new-task'),
  topicThreadHeader: document.getElementById('topic-thread-header'),
  btnBackToTopics: document.getElementById('btn-back-to-topics'),
  topicThreadTitle: document.getElementById('topic-thread-title'),
  topicThreadStatus: document.getElementById('topic-thread-status'),
  topicThreadMembers: document.getElementById('topic-thread-members'),
  btnManageTopicMembers: document.getElementById('btn-manage-topic-members'),
  btnResolveTopic: document.getElementById('btn-resolve-topic'),
  btnReopenTopic: document.getElementById('btn-reopen-topic'),
  btnArchiveTopic: document.getElementById('btn-archive-topic'),
  topicResolutionBanner: document.getElementById('topic-resolution-banner'),
  topicResolveBar: document.getElementById('topic-resolve-bar'),
  inputTopicResolution: document.getElementById('input-topic-resolution'),
  chkAnnounceChannel: document.getElementById('chk-announce-channel'),
  btnConfirmResolve: document.getElementById('btn-confirm-resolve'),
  btnCancelResolve: document.getElementById('btn-cancel-resolve'),
  searchResultBanner: document.getElementById('search-result-banner'),
  searchResultText: document.getElementById('search-result-text'),
  btnClearSearchBanner: document.getElementById('btn-clear-search-banner'),
  topicsView: document.getElementById('topics-view'),
  topicStatusFilterGroup: document.getElementById('topic-status-filter-group'),
  topicsList: document.getElementById('topics-list'),
  tasksView: document.getElementById('tasks-view'),
  taskStatusFilterGroup: document.getElementById('task-status-filter-group'),
  tasksEmptyBanner: document.getElementById('tasks-empty-banner'),
  tasksList: document.getElementById('tasks-list'),
  locksView: document.getElementById('locks-view'),
  btnNewLock: document.getElementById('btn-new-lock'),
  locksList: document.getElementById('locks-list'),
  timelineScroll: document.getElementById('timeline-scroll'),
  timelineList: document.getElementById('timeline-list'),
  composerTopicBar: document.getElementById('composer-topic-bar'),
  composerTopicLabel: document.getElementById('composer-topic-label'),
  btnExitTopicComposer: document.getElementById('btn-exit-topic-composer'),
  composerChannel: document.getElementById('composer-channel'),
  composerTarget: document.getElementById('composer-target'),
  composerPriority: document.getElementById('composer-priority'),
  composerRequireAck: document.getElementById('composer-require-ack'),
  composerDeliveryHint: document.getElementById('composer-delivery-hint'),
  composerDeliveryHintText: document.getElementById('composer-delivery-hint-text'),
  btnCopyWatchCmd: document.getElementById('btn-copy-watch-cmd'),
  composerQuickChips: document.getElementById('composer-quick-chips'),
  composerCopy: document.getElementById('composer-copy'),
  composerClear: document.getElementById('composer-clear'),
  clearConfirmBox: document.getElementById('clear-confirm-box'),
  clearConfirmLabel: document.getElementById('clear-confirm-label'),
  btnConfirmClear: document.getElementById('btn-confirm-clear'),
  btnCancelClear: document.getElementById('btn-cancel-clear'),
  composerInput: document.getElementById('composer-input'),
  composerSend: document.getElementById('composer-send'),
  toastContainer: document.getElementById('toast-container'),
  markdownModal: document.getElementById('markdown-modal'),
  markdownModalTitle: document.getElementById('markdown-modal-title'),
  markdownModalText: document.getElementById('markdown-modal-text'),
  btnCloseModal: document.getElementById('btn-close-modal'),
  btnSelectModal: document.getElementById('btn-select-modal'),
  btnDoneModal: document.getElementById('btn-done-modal'),
  channelModal: document.getElementById('channel-modal'),
  inputChannelName: document.getElementById('input-channel-name'),
  inputChannelDesc: document.getElementById('input-channel-desc'),
  channelModalMembers: document.getElementById('channel-modal-members'),
  btnSubmitChannel: document.getElementById('btn-submit-channel'),
  btnCancelChannel: document.getElementById('btn-cancel-channel'),
  btnCloseChannelModal: document.getElementById('btn-close-channel-modal'),
  topicModal: document.getElementById('topic-modal'),
  selectTopicChannel: document.getElementById('select-topic-channel'),
  inputTopicTitle: document.getElementById('input-topic-title'),
  inputTopicInitial: document.getElementById('input-topic-initial'),
  topicModalMembers: document.getElementById('topic-modal-members'),
  btnSubmitTopic: document.getElementById('btn-submit-topic'),
  btnCancelTopic: document.getElementById('btn-cancel-topic'),
  btnCloseTopicModal: document.getElementById('btn-close-topic-modal'),
  taskModal: document.getElementById('task-modal'),
  inputTaskTitle: document.getElementById('input-task-title'),
  inputTaskDesc: document.getElementById('input-task-desc'),
  selectTaskChannel: document.getElementById('select-task-channel'),
  selectTaskPriority: document.getElementById('select-task-priority'),
  selectTaskAssignee: document.getElementById('select-task-assignee'),
  btnSubmitTask: document.getElementById('btn-submit-task'),
  btnCancelTask: document.getElementById('btn-cancel-task'),
  btnCloseTaskModal: document.getElementById('btn-close-task-modal'),
  membersModal: document.getElementById('members-modal'),
  membersModalTitle: document.getElementById('members-modal-title'),
  membersModalHint: document.getElementById('members-modal-hint'),
  btnMembersSelectOnline: document.getElementById('btn-members-select-online'),
  btnMembersClearAll: document.getElementById('btn-members-clear-all'),
  membersModalList: document.getElementById('members-modal-list'),
  btnSubmitMembers: document.getElementById('btn-submit-members'),
  btnCancelMembers: document.getElementById('btn-cancel-members'),
  btnCloseMembersModal: document.getElementById('btn-close-members-modal'),
  wakeupModal: document.getElementById('wakeup-modal'),
  btnCloseWakeupModal: document.getElementById('btn-close-wakeup-modal'),
  wakeupModalTargetHint: document.getElementById('wakeup-modal-target-hint'),
  wakeupCommandText: document.getElementById('wakeup-command-text'),
  wakeupAuxActions: document.getElementById('wakeup-aux-actions'),
  btnWakeupSendCurrent: document.getElementById('btn-wakeup-send-current'),
  btnWakeupSpawnNew: document.getElementById('btn-wakeup-spawn-new'),
  btnCopyWakeupCmd: document.getElementById('btn-copy-wakeup-cmd'),
  btnDoneWakeupModal: document.getElementById('btn-done-wakeup-modal'),
  playbookModal: document.getElementById('playbook-modal'),
  btnClosePlaybookModal: document.getElementById('btn-close-playbook-modal'),
  playbookScenarios: document.getElementById('playbook-scenarios'),
  selectPlaybookChannel: document.getElementById('select-playbook-channel'),
  inputPlaybookGoal: document.getElementById('input-playbook-goal'),
  playbookModalMembers: document.getElementById('playbook-modal-members'),
  chkPlaybookSpawnNewWrap: document.getElementById('chk-playbook-spawn-new-wrap'),
  chkPlaybookSpawnNew: document.getElementById('chk-playbook-spawn-new'),
  btnCancelPlaybook: document.getElementById('btn-cancel-playbook'),
  btnSubmitPlaybook: document.getElementById('btn-submit-playbook'),
  lockModal: document.getElementById('lock-modal'),
  btnCloseLockModal: document.getElementById('btn-close-lock-modal'),
  inputLockPaths: document.getElementById('input-lock-paths'),
  lockQuickFilesWrap: document.getElementById('lock-quick-files-wrap'),
  lockQuickFiles: document.getElementById('lock-quick-files'),
  selectLockMode: document.getElementById('select-lock-mode'),
  selectLockTtl: document.getElementById('select-lock-ttl'),
  selectLockChannel: document.getElementById('select-lock-channel'),
  inputLockReason: document.getElementById('input-lock-reason'),
  btnCancelLock: document.getElementById('btn-cancel-lock'),
  btnSubmitLock: document.getElementById('btn-submit-lock'),
  cliSpawnModal: document.getElementById('cli-spawn-modal'),
  btnCloseCliSpawnModal: document.getElementById('btn-close-cli-spawn-modal'),
  cliSpawnEnvStatus: document.getElementById('cli-spawn-env-status'),
  cliSpawnPresets: document.getElementById('cli-spawn-presets'),
  cliSpawnSquadHint: document.getElementById('cli-spawn-squad-hint'),
  cliSpawnRoleChips: document.getElementById('cli-spawn-role-chips'),
  cliSpawnAlias: document.getElementById('cli-spawn-alias'),
  cliSpawnCwdChips: document.getElementById('cli-spawn-cwd-chips'),
  cliSpawnCwd: document.getElementById('cli-spawn-cwd'),
  cliSpawnChannel: document.getElementById('cli-spawn-channel'),
  cliSpawnPerm: document.getElementById('cli-spawn-perm'),
  cliSpawnModel: document.getElementById('cli-spawn-model'),
  btnRefreshCliEnv: document.getElementById('btn-refresh-cli-env'),
  cliSpawnPrompt: document.getElementById('cli-spawn-prompt'),
  btnCancelCliSpawn: document.getElementById('btn-cancel-cli-spawn'),
  btnSubmitCliSpawn: document.getElementById('btn-submit-cli-spawn'),
  cliImportModal: document.getElementById('cli-import-modal'),
  btnRefreshCliImport: document.getElementById('btn-refresh-cli-import'),
  btnCloseCliImportModal: document.getElementById('btn-close-cli-import-modal'),
  btnCopyCliCmdNew: document.getElementById('btn-copy-cli-cmd-new'),
  cliImportResumeExample: document.getElementById('cli-import-resume-example'),
  btnCopyCliCmdResume: document.getElementById('btn-copy-cli-cmd-resume'),
  cliImportChannel: document.getElementById('cli-import-channel'),
  cliImportList: document.getElementById('cli-import-list'),
  btnDoneCliImport: document.getElementById('btn-done-cli-import'),
  cliConsoleModal: document.getElementById('cli-console-modal'),
  cliConsoleTitle: document.getElementById('cli-console-title'),
  cliConsoleShortId: document.getElementById('cli-console-short-id'),
  cliConsoleStatus: document.getElementById('cli-console-status'),
  btnCloseCliConsoleModal: document.getElementById('btn-close-cli-console-modal'),
  cliConsolePerm: document.getElementById('cli-console-perm'),
  btnCliConsoleAutowake: document.getElementById('btn-cli-console-autowake'),
  btnCliConsoleCopyCmd: document.getElementById('btn-cli-console-copy-cmd'),
  btnCliConsoleStop: document.getElementById('btn-cli-console-stop'),
  cliConsoleMeta: document.getElementById('cli-console-meta'),
  cliConsoleLog: document.getElementById('cli-console-log'),
  cliConsoleInput: document.getElementById('cli-console-input'),
  btnCliConsoleSend: document.getElementById('btn-cli-console-send'),
};

function showToast(text, tone = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${tone}`;
  toast.textContent = text;
  els.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3200);
}

function setBanner(text) {
  state.bannerText = text || '';
  if (!state.bannerText) {
    els.statusBanner.hidden = true;
    els.statusBanner.textContent = '';
  } else {
    els.statusBanner.hidden = false;
    els.statusBanner.textContent = state.bannerText;
  }
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

function formatClock(ms) {
  const d = new Date(Number(ms) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatFullDateTime(ms) {
  const d = new Date(Number(ms) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatClock(ms)}`;
}

function formatAgo(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 10) return '刚刚';
  if (s < 60) return `${s}秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(m / 60);
  return `${h}小时前`;
}

function pathBasename(input) {
  if (!input || typeof input !== 'string') return '';
  const cleaned = input.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? (cleaned.slice(idx + 1) || cleaned) : cleaned;
}

function normalizePosixSegments(parts) {
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

function resolveFileUri(rawPath, workspace) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { error: '无效的文件路径' };
  }
  const trimmed = rawPath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return { uri: trimmed, path: trimmed };
  }

  const preferBackslash = (typeof workspace === 'string' && workspace.includes('\\')) || trimmed.includes('\\');
  let slashPath = trimmed.replace(/\\/g, '/');
  const isWinAbs = /^[a-zA-Z]:(\/|$)/.test(slashPath);
  const isUnc = slashPath.startsWith('//');
  const isPosixAbs = !isUnc && slashPath.startsWith('/');

  if (!isWinAbs && !isUnc && !isPosixAbs) {
    const ws = typeof workspace === 'string' ? workspace.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    if (!ws) {
      return { error: '无法解析相对路径：该会话未记录工作区路径' };
    }
    slashPath = `${ws}/${slashPath.replace(/^\.\//, '').replace(/^\/+/, '')}`;
  }

  if (/^[a-zA-Z]:(\/|$)/.test(slashPath)) {
    const drive = slashPath.slice(0, 2);
    const rest = normalizePosixSegments(slashPath.slice(2).split('/'));
    const encoded = rest.map((seg) => encodeURIComponent(seg)).join('/');
    const resolvedPath = preferBackslash ? `${drive}\\${rest.join('\\')}` : `${drive}/${rest.join('/')}`;
    return { uri: `file:///${drive}/${encoded}`, path: resolvedPath };
  }

  if (slashPath.startsWith('//')) {
    const parts = normalizePosixSegments(slashPath.slice(2).split('/'));
    if (parts.length === 0) return { error: '无效的网络路径' };
    const host = parts[0];
    const restParts = parts.slice(1);
    const rest = restParts.map((seg) => encodeURIComponent(seg)).join('/');
    const resolvedPath = preferBackslash
      ? `\\\\${host}${restParts.length ? `\\${restParts.join('\\')}` : ''}`
      : `//${host}/${restParts.join('/')}`;
    return { uri: `file://${host}/${rest}`, path: resolvedPath };
  }

  const parts = normalizePosixSegments(slashPath.split('/'));
  const resolvedPath = `/${parts.join('/')}`;
  return { uri: `file:///${parts.map((seg) => encodeURIComponent(seg)).join('/')}`, path: resolvedPath };
}

function sessionStateMeta(s) {
  if (s?.runState === 'running') {
    const isCli = s?.runtime === 'cli';
    return {
      label: isCli ? 'CLI 执行中' : '执行中',
      cls: 'status-online status-running',
      title: isCli
        ? 'agy CLI 后台正在执行回合并流式上报状态'
        : '会话正在执行，可实时收到 [SessionSync] 注入',
    };
  }
  if (s?.runState === 'watching') {
    return {
      label: '值守待命',
      cls: 'status-watching',
      title: '后台值守在线（0 Token 休眠），发消息预计 1 秒内自动唤醒',
    };
  }
  if (s?.runState === 'cli_ready') {
    return {
      label: '⚡ CLI 就绪',
      cls: 'status-cli-ready',
      title: 'agy CLI 托管待命（0 进程 0 Token），发消息或被 @ 将秒级自动拉起执行',
    };
  }
  if (s?.status === 'recent') {
    return {
      label: '近期(空闲)',
      cls: 'status-recent',
      title: '会话当前已空闲，消息将排队等待下次活跃',
    };
  }
  return {
    label: '已空闲',
    cls: 'status-idle',
    title: '会话当前已空闲，不会自动唤醒',
  };
}

function kindLabel(kind) {
  if (kind === 'conflict') return { text: '文件冲突', cls: 'badge-conflict' };
  if (kind === 'status') return { text: '状态', cls: 'badge-status' };
  if (kind === 'file_edit') return { text: '文件变更', cls: 'badge-file' };
  return { text: '普通', cls: '' };
}

function extractResultText(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function getChannelObj(channelName) {
  return state.channels.find((c) => c.name === channelName) || null;
}

function getChannelLabel(chOrName) {
  if (!chOrName) return '🌐 全局大厅';
  const rawName = typeof chOrName === 'object' ? (chOrName.name || '') : String(chOrName);
  const explicitDisplay = typeof chOrName === 'object'
    ? (chOrName.displayName || '')
    : (getChannelObj(rawName)?.displayName || '');
  if (explicitDisplay) return explicitDisplay;
  if (rawName === 'global') return '🌐 全局大厅';
  if (rawName.startsWith('ws:')) {
    const matched = state.sessions.find(
      (s) =>
        s &&
        typeof s.workspace === 'string' &&
        s.workspace.trim() &&
        (s.defaultChannel === rawName || (Array.isArray(s.channels) && s.channels.includes(rawName)))
    );
    if (matched) {
      const base = pathBasename(matched.workspace);
      if (base) return `📁 ${base}`;
    }
    const slug = rawName.slice(3).replace(/-[0-9a-f]{6}$/, '');
    return `📁 ${slug || rawName.slice(3)}`;
  }
  return `#${rawName}`;
}

function getChannelMemberIds(channelName) {
  const found = getChannelObj(channelName);
  if (found && Array.isArray(found.memberIds)) {
    return found.memberIds;
  }
  return state.sessions
    .filter((s) => Array.isArray(s.channels) && s.channels.includes(channelName))
    .map((s) => s.conversationId);
}

function getSessionAlias(conversationId) {
  if (!conversationId) return '';
  if (conversationId === 'human-ui') return '人工调度';
  const found = state.sessions.find((s) => s.conversationId === conversationId);
  return found?.alias || conversationId.slice(0, 6);
}

function getSelectedTopic() {
  if (!state.selectedTopicId) return null;
  return state.topics.find((t) => t.topicId === state.selectedTopicId) || null;
}

function topicStatusMeta(status) {
  if (status === 'resolved') return { label: '已解决', cls: 'is-resolved' };
  if (status === 'archived') return { label: '已归档', cls: 'is-archived' };
  return { label: '进行中', cls: 'is-open' };
}

function formatMessageForTransfer(msg) {
  const chLabel = getChannelLabel(msg.channel);
  const topicPart = msg.topicId ? ` | 话题: ${msg.topicTitle || msg.topicId}` : '';
  const toPart = msg.toSession ? ` -> @${msg.toSession}` : '';
  const prioPart = msg.priority === 'urgent' ? ' [紧急]' : '';
  const kindPart = msg.kind && msg.kind !== 'msg' ? ` [${kindLabel(msg.kind).text}]` : '';
  return `[同步消息 #${msg.seq} | 频道: ${chLabel}${topicPart} | ${formatFullDateTime(msg.createdAt)} | 来自: ${msg.senderAlias}${toPart}${prioPart}${kindPart}]\n${msg.body}`;
}

function isAuxSurface() {
  const caps = state.hostCapabilities;
  return Boolean(caps?.message || caps?.updateModelContext);
}

function getSelectedSession() {
  if (!state.selectedSessionId) return null;
  return state.sessions.find((s) => s.conversationId === state.selectedSessionId) || null;
}

function toggleSessionSelection(session) {
  if (!session || !session.conversationId) return;
  if (state.selectedSessionId === session.conversationId) {
    state.selectedSessionId = null;
    if (
      state.composerTarget === session.alias ||
      state.composerTarget === session.conversationId
    ) {
      state.composerTarget = '';
    }
  } else {
    state.selectedSessionId = session.conversationId;
    const syncChannel = session.defaultChannel || (Array.isArray(session.channels) ? session.channels[0] : '');
    if (syncChannel) {
      state.composerChannel = syncChannel;
      state.composerChannelTouched = true;
    }
    state.composerTarget = session.alias || session.conversationId || '';
  }
  renderAll();
}

function clearSessionSelection() {
  const prev = getSelectedSession();
  state.selectedSessionId = null;
  if (prev && (state.composerTarget === prev.alias || state.composerTarget === prev.conversationId)) {
    state.composerTarget = '';
  }
  renderAll();
}

function applySnapshot(snapshot, { resetUnread = false, forceScroll = false } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const wasNearBottom = !state.hasInitialSnapshot ||
    (els.timelineScroll.scrollHeight - els.timelineScroll.scrollTop - els.timelineScroll.clientHeight < 56);

  const prevSelectedSession = getSelectedSession();
  const prevLatestSeq = state.latestSeq;
  const prevSeenSeqs = new Set(state.seenSeqs);
  const wasInitialized = state.hasInitialSnapshot;
  state.dbPath = snapshot.dbPath || state.dbPath;
  state.serverTime = Number(snapshot.serverTime || Date.now());
  state.channels = Array.isArray(snapshot.channels) ? snapshot.channels : [];
  state.sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  if (Array.isArray(snapshot.topics)) {
    state.topics = snapshot.topics;
  }
  if (Array.isArray(snapshot.locks)) {
    state.locks = snapshot.locks;
  }
  if (Array.isArray(snapshot.tasks)) {
    state.tasks = snapshot.tasks;
  }
  if (Array.isArray(snapshot.activeCliJobs)) {
    state.activeCliJobs = snapshot.activeCliJobs;
  }
  if (snapshot.uiPrefs && typeof snapshot.uiPrefs === 'object') {
    state.uiPrefs = {
      onboardingDismissed: Boolean(snapshot.uiPrefs.onboardingDismissed),
      collapseFileEdits: snapshot.uiPrefs.collapseFileEdits !== false,
      hideBlankIdleSessions: Boolean(snapshot.uiPrefs.hideBlankIdleSessions),
      fxEnabled: snapshot.uiPrefs.fxEnabled !== false,
    };
  }

  const incomingMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const serverLatestSeq = Number(snapshot.latestSeq || 0);
  const isIncremental = Boolean(snapshot.incremental);

  if (!isIncremental || serverLatestSeq < prevLatestSeq) {
    state.messages = incomingMessages.slice(-MAX_LOCAL_MESSAGES);
    state.seenSeqs = new Set(state.messages.map((m) => m.seq));
    if (resetUnread) {
      state.unreadByChannel.clear();
      state.unreadByTopic.clear();
    } else if (wasInitialized) {
      for (const msg of state.messages) {
        if (msg.seq > prevLatestSeq && !prevSeenSeqs.has(msg.seq)) {
          if (state.selectedChannel !== '__all__' && msg.channel !== state.selectedChannel) {
            state.unreadByChannel.set(msg.channel, (state.unreadByChannel.get(msg.channel) || 0) + 1);
          }
          if (msg.topicId && msg.topicId !== state.selectedTopicId) {
            state.unreadByTopic.set(msg.topicId, (state.unreadByTopic.get(msg.topicId) || 0) + 1);
          }
        }
      }
    }
  } else if (incomingMessages.length > 0) {
    const indexBySeq = new Map(state.messages.map((m, i) => [m.seq, i]));
    for (const msg of incomingMessages) {
      const existingIdx = indexBySeq.get(msg.seq);
      if (existingIdx !== undefined) {
        state.messages[existingIdx] = msg;
        continue;
      }
      state.seenSeqs.add(msg.seq);
      state.messages.push(msg);
      if (wasInitialized) {
        if (state.selectedChannel !== '__all__' && msg.channel !== state.selectedChannel) {
          state.unreadByChannel.set(msg.channel, (state.unreadByChannel.get(msg.channel) || 0) + 1);
        }
        if (msg.topicId && msg.topicId !== state.selectedTopicId) {
          state.unreadByTopic.set(msg.topicId, (state.unreadByTopic.get(msg.topicId) || 0) + 1);
        }
      }
    }
    state.messages.sort((a, b) => a.seq - b.seq);
    if (state.messages.length > MAX_LOCAL_MESSAGES) {
      state.messages = state.messages.slice(-MAX_LOCAL_MESSAGES);
      state.seenSeqs = new Set(state.messages.map((m) => m.seq));
    }
  }

  state.latestSeq = isIncremental ? Math.max(prevLatestSeq, serverLatestSeq) : serverLatestSeq;
  state.hasInitialSnapshot = true;

  if (state.requestedChannel) {
    const matchedCh = state.channels.find(
      (c) => c.name === state.requestedChannel || (c.displayName && c.displayName.toLowerCase() === state.requestedChannel)
    );
    if (matchedCh) {
      state.selectedChannel = matchedCh.name;
      state.composerChannel = matchedCh.name;
      state.requestedChannel = null;
    }
  }

  const availableChannelNames = state.channels.map((c) => c.name);
  if (state.selectedChannel !== '__all__' && !availableChannelNames.includes(state.selectedChannel)) {
    state.selectedChannel = '__all__';
    if (state.channelSubView === 'topics') {
      state.channelSubView = 'messages';
    }
  }
  if (state.selectedTopicId) {
    const activeTopic = getSelectedTopic();
    if (!activeTopic) {
      state.selectedTopicId = null;
      state.resolveBarOpen = false;
      state.clearConfirmTopicId = null;
    } else {
      state.unreadByTopic.set(state.selectedTopicId, 0);
      if (!isIncremental && incomingMessages.length >= 80) {
        loadTopicHistory(state.selectedTopicId);
      }
    }
  }
  if (!state.composerChannelTouched) {
    if (state.selectedTopicId) {
      const activeTopic = getSelectedTopic();
      if (activeTopic) state.composerChannel = activeTopic.channel;
    } else if (state.selectedChannel !== '__all__') {
      state.composerChannel = state.selectedChannel;
    } else if (availableChannelNames.length > 0 && !availableChannelNames.includes(state.composerChannel)) {
      state.composerChannel = availableChannelNames[0];
    }
  } else if (availableChannelNames.length > 0 && !availableChannelNames.includes(state.composerChannel)) {
    state.composerChannel = availableChannelNames[0];
    state.composerChannelTouched = false;
  }

  if (state.selectedSessionId) {
    const nextSelected = getSelectedSession();
    if (!nextSelected) {
      state.selectedSessionId = null;
      if (
        prevSelectedSession &&
        (state.composerTarget === prevSelectedSession.alias ||
          state.composerTarget === prevSelectedSession.conversationId)
      ) {
        state.composerTarget = '';
      }
    } else if (
      prevSelectedSession &&
      prevSelectedSession.alias !== nextSelected.alias &&
      state.composerTarget === prevSelectedSession.alias
    ) {
      state.composerTarget = nextSelected.alias;
    }
  }

  setBanner('');
  renderAll({ scrollToBottom: forceScroll || (wasNearBottom && incomingMessages.length > 0) });
}

function getFilteredMessages() {
  const q = state.searchQuery.trim().toLowerCase();
  const selectedSession = getSelectedSession();
  const useServerSearch = Boolean(
    q &&
    state.searchResult &&
    state.searchResult.query.toLowerCase() === q &&
    Array.isArray(state.searchResult.messages)
  );
  const source = useServerSearch ? state.searchResult.messages : state.messages;
  return source.filter((m) => {
    if (!useServerSearch) {
      if (state.selectedTopicId) {
        if (m.topicId !== state.selectedTopicId) return false;
      } else if (state.selectedChannel !== '__all__') {
        if (m.channel !== state.selectedChannel || m.topicId) return false;
      }
    }
    if (selectedSession) {
      const matchesSession =
        m.senderId === selectedSession.conversationId ||
        m.toSession === selectedSession.alias ||
        m.toSession === selectedSession.conversationId;
      if (!matchesSession) return false;
    }
    if (state.kindFilter === 'collab' && m.kind === 'file_edit') {
      return false;
    }
    if (state.kindFilter === 'file_edit' && m.kind !== 'file_edit') {
      return false;
    }
    if (state.kindFilter === 'urgent' && m.priority !== 'urgent') {
      return false;
    }
    if (!q || useServerSearch) return true;
    const hay = [
      m.body || '',
      m.senderAlias || '',
      m.senderId || '',
      m.toSession || '',
      m.channel || '',
      getChannelLabel(m.channel),
      m.topicTitle || '',
      m.topicId || '',
      m.kind || '',
    ].join('\n').toLowerCase();
    return hay.includes(q);
  });
}

function getFilteredTasks() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.tasks.filter((t) => {
    if (state.selectedChannel !== '__all__' && t.channel !== state.selectedChannel) {
      return false;
    }
    if (!q) return true;
    const hay = [
      t.title || '',
      t.description || '',
      t.taskId || '',
      t.assigneeAlias || '',
      t.assigneeId || '',
      t.channel || '',
      getChannelLabel(t.channel),
    ].join('\n').toLowerCase();
    return hay.includes(q);
  });
}

function getFilteredLocks() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.locks.filter((l) => {
    if (state.selectedChannel !== '__all__' && l.channel && l.channel !== state.selectedChannel) {
      return false;
    }
    if (!q) return true;
    const hay = [
      l.pathPattern || '',
      l.ownerAlias || '',
      l.ownerId || '',
      l.reason || '',
      l.mode || '',
      l.channel || '',
      getChannelLabel(l.channel),
    ].join('\n').toLowerCase();
    return hay.includes(q);
  });
}

function getFilteredTopics() {
  if (state.selectedChannel === '__all__') return [];
  const q = state.searchQuery.trim().toLowerCase();
  return state.topics.filter((t) => {
    if (t.channel !== state.selectedChannel) return false;
    if (state.topicStatusFilter !== 'all' && t.status !== state.topicStatusFilter) {
      return false;
    }
    if (!q) return true;
    const memberNames = (t.memberIds || []).map((cid) => getSessionAlias(cid));
    const hay = [
      t.title || '',
      t.topicId || '',
      t.resolution || '',
      t.lastMessagePreview || '',
      t.lastSenderAlias || '',
      ...memberNames,
    ].join('\n').toLowerCase();
    return hay.includes(q);
  });
}

function isBlankIdleSession(s) {
  if (!s) return false;
  if (
    s.status === 'online' ||
    s.runState === 'running' ||
    s.runState === 'watching' ||
    s.runState === 'cli_ready'
  ) {
    return false;
  }
  const hasSummary = Boolean((s.taskSummary || '').trim());
  const hasFiles = Array.isArray(s.lastEditedFiles) && s.lastEditedFiles.length > 0;
  const hasCustomAlias = Boolean(s.alias && !s.alias.startsWith('sess-'));
  return !hasSummary && !hasFiles && !hasCustomAlias;
}

function getFilteredSessions() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.sessions.filter((s) => {
    if (state.onlineOnly && s.status !== 'online') {
      return false;
    }
    if (state.uiPrefs?.hideBlankIdleSessions && isBlankIdleSession(s)) {
      return false;
    }
    if (state.selectedChannel !== '__all__' && !(s.channels || []).includes(state.selectedChannel)) {
      return false;
    }
    if (!q) return true;
    const hay = [
      s.alias || '',
      s.shortId || '',
      s.conversationId || '',
      s.workspace || '',
      s.taskSummary || '',
      s.gitBranch || '',
      s.gitWorktree || '',
      ...(s.channels || []),
      ...(s.lastEditedFiles || []),
    ].join('\n').toLowerCase();
    return hay.includes(q);
  });
}

function renderTopbar() {
  const auxMode = isAuxSurface();
  const fxActive = isFxEnabled();
  if (els.appShell) {
    els.appShell.classList.toggle('is-fx-off', !fxActive);
  }
  if (els.btnToggleFx) {
    els.btnToggleFx.classList.toggle('is-active', fxActive);
    els.btnToggleFx.setAttribute('aria-pressed', String(fxActive));
  }
  syncParticleFxState();

  els.surfaceModeBadge.textContent = auxMode ? '侧栏协同' : '全局总览';
  els.surfaceModeBadge.classList.toggle('is-aux', auxMode);
  els.surfaceModeBadge.title = auxMode
    ? '当前宿主支持侧栏消息推入或上下文挂载'
    : '当前为全局总览模式';

  els.livePill.classList.toggle('is-live', state.autoRefresh);
  els.livePillText.textContent = state.autoRefresh ? '实时 · 2秒' : '已暂停';
  els.btnAutoRefresh.classList.toggle('is-active', state.autoRefresh);
  els.btnAutoRefresh.setAttribute('aria-pressed', String(state.autoRefresh));

  const isManualRefreshing = state.manualRefreshInFlight || Boolean(state.pendingRefresh?.manual);
  els.btnRefresh.disabled = isManualRefreshing;
  els.btnRefresh.textContent = isManualRefreshing ? '刷新中…' : '刷新';

  const onlineCount = state.sessions.filter((s) => s.status === 'online').length;
  const watchingCount = state.sessions.filter((s) => s.runState === 'watching').length;
  const cliCount = state.sessions.filter(
    (s) => s.runtime === 'cli' && (s.runState === 'cli_ready' || s.runState === 'running')
  ).length;
  if (!state.hasInitialSnapshot) {
    els.summaryBadge.textContent = '等待同步数据…';
  } else if (cliCount > 0) {
    const watchPart = watchingCount > 0 ? ` · 值守 ${watchingCount}` : '';
    els.summaryBadge.textContent = `在线 ${onlineCount}/${state.sessions.length} · CLI ${cliCount}${watchPart} · seq=${state.latestSeq}`;
  } else if (watchingCount > 0) {
    els.summaryBadge.textContent = `在线 ${onlineCount}/${state.sessions.length} · 值守 ${watchingCount} · seq=${state.latestSeq}`;
  } else {
    els.summaryBadge.textContent = `在线 ${onlineCount}/${state.sessions.length} · seq=${state.latestSeq}`;
  }

  els.btnClearSearch.hidden = !state.searchQuery;
}

function renderChannelTabs() {
  const frag = document.createDocumentFragment();
  const totalUnread = Array.from(state.unreadByChannel.values()).reduce((sum, n) => sum + n, 0);

  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = `channel-tab${state.selectedChannel === '__all__' ? ' is-active' : ''}`;
  allBtn.dataset.channel = '__all__';
  allBtn.setAttribute('role', 'tab');
  allBtn.setAttribute('aria-selected', String(state.selectedChannel === '__all__'));
  const allLabel = document.createElement('span');
  allLabel.className = 'tab-name';
  allLabel.textContent = '全部频道';
  allBtn.appendChild(allLabel);
  if (totalUnread > 0 && state.selectedChannel !== '__all__') {
    const badge = document.createElement('span');
    badge.className = 'unread-badge';
    badge.textContent = String(totalUnread);
    allBtn.appendChild(badge);
  }
  frag.appendChild(allBtn);

  for (const ch of state.channels) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const active = state.selectedChannel === ch.name;
    const label = getChannelLabel(ch);
    btn.className = `channel-tab${active ? ' is-active' : ''}`;
    btn.dataset.channel = ch.name;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(active));
    btn.title = `${label} (${ch.name})${ch.description ? ` - ${ch.description}` : ''}（${ch.messageCount} 条消息，${ch.activeSessionCount} 个活跃会话）`;

    const nameEl = document.createElement('span');
    nameEl.className = 'tab-name';
    nameEl.textContent = label;
    btn.appendChild(nameEl);

    const unread = active ? 0 : (state.unreadByChannel.get(ch.name) || 0);
    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = String(unread);
      btn.appendChild(badge);
    } else if (ch.activeSessionCount > 0) {
      const countEl = document.createElement('span');
      countEl.className = 'tab-count';
      countEl.textContent = String(ch.activeSessionCount);
      btn.appendChild(countEl);
    }

    frag.appendChild(btn);
  }

  els.channelTabs.replaceChildren(frag);
}

function buildSessionCardElement(s, { isDetailDrawer = false, chipOnly = false, staggerIdx = 0 } = {}) {
  const card = document.createElement('div');
  const isSelected = state.selectedSessionId === s.conversationId;
  const isCli = s.runtime === 'cli';
  const classes = [
    'session-card',
    `is-state-${s.runState || 'idle'}`,
    `is-runtime-${isCli ? 'cli' : 'desktop'}`,
  ];
  if (isSelected && !isDetailDrawer) classes.push('is-selected');
  if (!isDetailDrawer && !state.animatedSessionIds.has(s.conversationId)) {
    classes.push('is-entering');
    card.style.setProperty('--stagger-idx', String(Math.min(Math.max(0, staggerIdx), 8)));
    state.animatedSessionIds.add(s.conversationId);
  }
  card.className = classes.join(' ');
  card.dataset.sessionId = s.conversationId;

  const head = document.createElement('div');
  head.className = 'session-card-head';

  const identity = document.createElement('div');
  identity.className = 'session-identity';

  const aliasEl = document.createElement('span');
  aliasEl.className = 'session-alias';
  aliasEl.textContent = s.alias || s.shortId;
  aliasEl.title = `${s.alias} (${s.conversationId})`;

  const idEl = document.createElement('span');
  idEl.className = 'session-short-id';
  idEl.textContent = s.shortId || s.conversationId.slice(0, 6);

  identity.append(aliasEl, idEl);

  const headBadges = document.createElement('span');
  headBadges.className = 'session-head-badges';

  const runtimePill = document.createElement('span');
  runtimePill.className = `runtime-pill ${isCli ? 'is-cli' : 'is-desktop'}`;
  runtimePill.textContent = isCli ? '💻 CLI' : '🖥 桌面';
  runtimePill.title = isCli ? 'agy CLI 协同终端' : 'Antigravity 桌面会话';

  const meta = sessionStateMeta(s);
  const badge = document.createElement('span');
  badge.className = `status-badge ${meta.cls}`;
  badge.textContent = meta.label;
  badge.title = `${meta.title}（最后活跃：${formatAgo(s.lastSeenAgoSec)}）`;

  headBadges.append(runtimePill, badge);
  head.append(identity, headBadges);
  card.appendChild(head);

  if (!chipOnly) {
    const taskEl = document.createElement('div');
    const summaryText = typeof s.taskSummary === 'string' ? s.taskSummary.trim() : '';
    taskEl.className = `session-task-summary${summaryText ? '' : ' is-empty'}`;
    taskEl.textContent = summaryText ? `📌 ${summaryText}` : '📌 暂无任务摘要（子会话或新会话）';
    if (summaryText) taskEl.title = summaryText;
    card.appendChild(taskEl);

    const cliStepText = typeof s.cliLastStep === 'string' ? s.cliLastStep.trim() : '';
    if (isCli && cliStepText) {
      const stepEl = document.createElement('div');
      stepEl.className = 'session-cli-step';
      stepEl.textContent = cliStepText;
      stepEl.title = cliStepText;
      card.appendChild(stepEl);
    }
  }

  if (s.gitBranch || s.gitWorktree) {
    const gitRow = document.createElement('div');
    gitRow.className = 'session-git-row';
    if (s.gitBranch) {
      const branchEl = document.createElement('span');
      branchEl.className = 'git-branch-pill';
      branchEl.textContent = `⎇ ${s.gitBranch}`;
      branchEl.title = `Git 分支：${s.gitBranch}`;
      gitRow.appendChild(branchEl);
    }
    if (s.gitWorktree) {
      const wtEl = document.createElement('span');
      wtEl.className = 'git-worktree-pill';
      wtEl.textContent = `wt:${s.gitWorktree}`;
      wtEl.title = `Git Worktree：${s.gitWorktree}`;
      gitRow.appendChild(wtEl);
    }
    card.appendChild(gitRow);
  }

  if (chipOnly) {
    return card;
  }

  const body = document.createElement('div');
  body.className = 'session-card-body';

  if (state.editingSessionId === s.conversationId) {
    const form = document.createElement('div');
    form.className = 'rename-form';
    form.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    const formRow = document.createElement('div');
    formRow.className = 'rename-form-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 48;
    input.className = 'rename-input';
    input.value = state.editingAliasDraft;
    input.placeholder = '输入角色或别名…';
    input.dataset.renameInput = s.conversationId;
    input.disabled = state.renamingInFlight;
    input.addEventListener('input', (e) => {
      state.editingAliasDraft = e.target.value;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitRename(s.conversationId);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelRename();
      }
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-xs btn-primary';
    saveBtn.textContent = state.renamingInFlight ? '保存中…' : '保存';
    saveBtn.disabled = state.renamingInFlight;
    saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      submitRename(s.conversationId);
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-xs btn-ghost';
    cancelBtn.textContent = '取消';
    cancelBtn.disabled = state.renamingInFlight;
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      cancelRename();
    });

    formRow.append(input, saveBtn, cancelBtn);

    const presetsRow = document.createElement('div');
    presetsRow.className = 'role-presets-row';
    for (const role of ROLE_PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'role-preset-chip';
      chip.textContent = role;
      chip.disabled = state.renamingInFlight;
      chip.title = `一键设为「${role}」`;
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        state.editingAliasDraft = role;
        input.value = role;
        submitRename(s.conversationId);
      });
      presetsRow.appendChild(chip);
    }

    form.append(formRow, presetsRow);
    body.appendChild(form);
  } else {
    const metaRow = document.createElement('div');
    metaRow.className = 'session-meta-row';

    const wsEl = document.createElement('span');
    wsEl.className = 'session-workspace';
    const wsBase = pathBasename(s.workspace);
    wsEl.textContent = wsBase ? `${wsBase} · ${formatAgo(s.lastSeenAgoSec)}` : `未绑定工作区 · ${formatAgo(s.lastSeenAgoSec)}`;
    wsEl.title = s.workspace || '未记录工作区路径';

    const actions = document.createElement('div');
    actions.className = 'session-actions-inline';

    if (isCli) {
      const consoleBtn = document.createElement('button');
      consoleBtn.type = 'button';
      consoleBtn.className = 'btn btn-xs btn-ghost btn-cli-console';
      consoleBtn.textContent = '📺 控制台';
      consoleBtn.title = '打开 CLI 实时流式控制台、切换权限或直接发送指令';
      consoleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openCliConsoleModal(s);
      });
      actions.appendChild(consoleBtn);

      if (s.runState === 'running') {
        const isStoppingCli = state.stoppingCliIds.has(s.conversationId);
        const stopCliBtn = document.createElement('button');
        stopCliBtn.type = 'button';
        stopCliBtn.className = 'btn btn-xs btn-stop-watch btn-cli-stop';
        stopCliBtn.textContent = isStoppingCli ? '停止中…' : '⏹ 停止';
        stopCliBtn.title = '停止当前正在执行的 CLI 回合';
        stopCliBtn.disabled = isStoppingCli;
        stopCliBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          stopCliWorker(s);
        });
        actions.appendChild(stopCliBtn);
      } else if (s.runState === 'watching') {
        const isStopping = state.stoppingWatchIds.has(s.conversationId);
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'btn btn-xs btn-stop-watch';
        stopBtn.dataset.stopWatch = s.conversationId;
        stopBtn.textContent = isStopping ? '停止中…' : '停止值守';
        stopBtn.title = '通知该会话退出后台值守待命状态';
        stopBtn.disabled = isStopping;
        stopBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          stopWatchSession(s);
        });
        actions.appendChild(stopBtn);
      } else {
        const isConfiguring = state.configuringCliIds.has(s.conversationId);
        const autoWakeEnabled = Boolean(s.cliAutoWake);
        const autoWakeBtn = document.createElement('button');
        autoWakeBtn.type = 'button';
        autoWakeBtn.className = `btn btn-xs btn-cli-autowake${autoWakeEnabled ? ' is-active' : ' btn-ghost'}`;
        autoWakeBtn.textContent = isConfiguring
          ? '切换中…'
          : (autoWakeEnabled ? '⚡ 自动唤醒' : '⚪ 未托管');
        autoWakeBtn.title = autoWakeEnabled
          ? '已开启自动唤醒（0 进程 0 Token），点击切换为未托管'
          : '当前未托管自动唤醒，点击开启自动唤醒';
        autoWakeBtn.disabled = isConfiguring;
        autoWakeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleCliAutoWake(s, !autoWakeEnabled);
        });
        actions.appendChild(autoWakeBtn);
      }
    } else if (s.runState === 'watching') {
      const isStopping = state.stoppingWatchIds.has(s.conversationId);
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-xs btn-stop-watch';
      stopBtn.dataset.stopWatch = s.conversationId;
      stopBtn.textContent = isStopping ? '停止中…' : '停止值守';
      stopBtn.title = '通知该会话退出后台值守待命状态';
      stopBtn.disabled = isStopping;
      stopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        stopWatchSession(s);
      });
      actions.appendChild(stopBtn);
    } else if (s.runState === 'idle') {
      const wakeBtn = document.createElement('button');
      wakeBtn.type = 'button';
      wakeBtn.className = 'btn btn-xs btn-ghost btn-wakeup-session';
      wakeBtn.textContent = '🌙 值守';
      wakeBtn.title = '查看如何让该空闲会话进入 0-Token 值守待命模式';
      wakeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openWakeupModal(s);
      });
      actions.appendChild(wakeBtn);
    }

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn btn-xs btn-ghost';
    renameBtn.textContent = (s.alias || '').startsWith('sess-') ? '设角色' : '改名';
    renameBtn.title = '修改会话别名或套用角色预设';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startRename(s);
    });

    const askBtn = document.createElement('button');
    askBtn.type = 'button';
    askBtn.className = 'btn btn-xs btn-ghost btn-ask-progress';
    askBtn.textContent = '问进度';
    askBtn.title = `向 ${s.alias} 预填进度询问并要求回执`;
    askBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      prefillProgressInquiry(s);
    });

    const mentionBtn = document.createElement('button');
    mentionBtn.type = 'button';
    mentionBtn.className = 'btn btn-xs btn-ghost';
    mentionBtn.textContent = '@TA';
    mentionBtn.title = `定向发消息给 ${s.alias}`;
    mentionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      focusReplyTo(s.alias, s.defaultChannel);
    });

    actions.append(renameBtn, askBtn, mentionBtn);
    metaRow.append(wsEl, actions);
    body.appendChild(metaRow);
  }

  if (Array.isArray(s.channels) && s.channels.length > 0) {
    const chRow = document.createElement('div');
    chRow.className = 'session-channels';
    for (const ch of s.channels) {
      const chLabel = getChannelLabel(ch);
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'mini-pill';
      pill.dataset.channel = ch;
      pill.textContent = chLabel;
      pill.title = `切换到频道 ${chLabel} (${ch})`;
      pill.addEventListener('click', (e) => {
        e.stopPropagation();
        selectChannel(ch);
      });
      chRow.appendChild(pill);
    }
    body.appendChild(chRow);
  }

  const memberTopicIds = Array.isArray(s.topicIds) ? s.topicIds : [];
  const sessionTopics = state.topics.filter((t) =>
    t &&
    t.status !== 'archived' &&
    (memberTopicIds.includes(t.topicId) || (Array.isArray(t.memberIds) && t.memberIds.includes(s.conversationId)))
  );
  if (sessionTopics.length > 0) {
    const topicRow = document.createElement('div');
    topicRow.className = 'session-topics';
    for (const t of sessionTopics) {
      const tPill = document.createElement('button');
      tPill.type = 'button';
      tPill.className = 'mini-pill mini-topic-pill';
      tPill.dataset.topicId = t.topicId;
      tPill.textContent = `💬 ${t.title}`;
      tPill.title = `进入话题：${t.title}（${topicStatusMeta(t.status).label}）`;
      tPill.addEventListener('click', (e) => {
        e.stopPropagation();
        openTopic(t.topicId);
      });
      topicRow.appendChild(tPill);
    }
    body.appendChild(topicRow);
  }

  if (Array.isArray(s.lastEditedFiles) && s.lastEditedFiles.length > 0) {
    const filesWrap = document.createElement('div');
    filesWrap.className = 'session-files-wrap';

    const filesLabel = document.createElement('span');
    filesLabel.className = 'session-files-label';
    filesLabel.textContent = '最近编辑文件';

    const filesList = document.createElement('div');
    filesList.className = 'session-files';
    for (const filePath of s.lastEditedFiles) {
      const itemWrap = document.createElement('span');
      itemWrap.className = 'file-pill-item';

      const fileBtn = document.createElement('button');
      fileBtn.type = 'button';
      fileBtn.className = 'file-pill';
      fileBtn.textContent = pathBasename(filePath) || filePath;
      fileBtn.title = isAuxSurface()
        ? `在侧栏打开：${filePath}`
        : `文件路径：${filePath}（点击复制路径）`;
      fileBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openFileInAuxPane(filePath, s.workspace);
      });

      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'btn btn-xs btn-ghost btn-lock-file';
      lockBtn.textContent = '🔒';
      lockBtn.title = `为 ${filePath} 添加人工文件保护锁`;
      lockBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openLockModal({
          path: filePath,
          channel: s.defaultChannel || (Array.isArray(s.channels) ? s.channels[0] : '') || '',
          workspace: s.workspace || '',
        });
      });

      itemWrap.append(fileBtn, lockBtn);
      filesList.appendChild(itemWrap);
    }

    filesWrap.append(filesLabel, filesList);
    body.appendChild(filesWrap);
  }

  card.appendChild(body);
  return card;
}

function buildCliJobCardElement(job, { compact = false } = {}) {
  const isError = job.status === 'error';
  const card = document.createElement('div');
  card.className = `cli-job-card${isError ? ' is-error' : ' is-spawning'}`;
  card.dataset.jobId = job.jobId;

  const head = document.createElement('div');
  head.className = 'cli-job-head';

  const title = document.createElement('span');
  title.className = 'cli-job-title';
  title.textContent = `💻 ${job.alias || job.jobId}`;
  title.title = `${job.alias || job.jobId} (${job.jobId})`;

  const badge = document.createElement('span');
  badge.className = `status-badge ${isError ? 'status-error' : 'status-spawning'}`;
  badge.textContent = isError ? '启动失败' : '拉起中…';

  head.append(title, badge);
  card.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'cli-job-meta';

  const info = document.createElement('span');
  const wsLabel = pathBasename(job.cwd) || '默认工作区';
  info.textContent = compact
    ? wsLabel
    : `${wsLabel} · ${getChannelLabel(job.channel || 'global')}`;

  const isStopping = state.stoppingJobIds.has(job.jobId);
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-xs btn-stop-watch btn-cancel-cli-job';
  cancelBtn.textContent = isStopping ? '处理中…' : (isError ? '✕ 关闭' : '⏹ 取消');
  cancelBtn.disabled = isStopping;
  cancelBtn.title = isError ? '关闭失败任务提示' : '取消正在启动的后台 CLI 进程';
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    stopCliJob(job);
  });

  meta.append(info, cancelBtn);
  card.appendChild(meta);

  if (!compact && isError && job.errorText) {
    const errEl = document.createElement('div');
    errEl.className = 'cli-job-error';
    errEl.textContent = job.errorText;
    card.appendChild(errEl);
  }

  return card;
}

function renderSessions() {
  const activeRenameEl = document.activeElement?.dataset?.renameInput;
  if (activeRenameEl && state.editingSessionId === activeRenameEl) {
    return;
  }

  const sessions = getFilteredSessions();
  const activeJobs = (state.activeCliJobs || []).filter(
    (j) => j && (j.status === 'spawning' || j.status === 'error')
  );
  els.sessionsCount.textContent = String(sessions.length);
  const hideBlank = Boolean(state.uiPrefs?.hideBlankIdleSessions);
  els.btnHideBlankIdle.classList.toggle('is-active', hideBlank);
  els.btnHideBlankIdle.setAttribute('aria-pressed', String(hideBlank));
  els.btnOnlineOnly.classList.toggle('is-active', state.onlineOnly);
  els.btnOnlineOnly.setAttribute('aria-pressed', String(state.onlineOnly));
  els.sessionsPanel.classList.toggle('is-expanded', state.sessionsExpanded);
  els.btnToggleSessions.textContent = state.sessionsExpanded ? '收起详情' : '展开详情';
  els.btnToggleSessions.setAttribute('aria-expanded', String(state.sessionsExpanded));

  if (sessions.length === 0 && activeJobs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.hasInitialSnapshot ? '当前筛选下暂无活跃会话' : '正在加载活跃会话…';
    els.sessionsList.replaceChildren(empty);
    els.sessionDetailDrawer.hidden = true;
    els.sessionDetailDrawer.replaceChildren();
    return;
  }

  const isCompactMobile = window.innerWidth < 640 && !state.sessionsExpanded;
  const frag = document.createDocumentFragment();
  for (const job of activeJobs) {
    frag.appendChild(buildCliJobCardElement(job, { compact: isCompactMobile }));
  }

  let cardIdx = 0;
  const appendSessionCard = (s) => {
    const card = buildSessionCardElement(s, { chipOnly: isCompactMobile, staggerIdx: cardIdx++ });
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input, a, select, textarea, .rename-form')) return;
      toggleSessionSelection(s);
    });
    frag.appendChild(card);
  };

  if (isCompactMobile) {
    for (const s of sessions) {
      appendSessionCard(s);
    }
  } else {
    const activeGroup = sessions.filter(
      (s) =>
        s.status === 'online' ||
        s.runState === 'running' ||
        s.runState === 'watching' ||
        s.runState === 'cli_ready'
    );
    const dormantGroup = sessions.filter(
      (s) =>
        s.status !== 'online' &&
        s.runState !== 'running' &&
        s.runState !== 'watching' &&
        s.runState !== 'cli_ready'
    );
    if (activeGroup.length > 0) {
      const hdr = document.createElement('div');
      hdr.className = 'sessions-group-header';
      hdr.textContent = `🟢 在线与自动响应 (${activeGroup.length})`;
      frag.appendChild(hdr);
      for (const s of activeGroup) appendSessionCard(s);
    }
    if (dormantGroup.length > 0) {
      const hdr = document.createElement('div');
      hdr.className = 'sessions-group-header';
      hdr.textContent = `⚪ 已休眠会话 (${dormantGroup.length})`;
      frag.appendChild(hdr);
      for (const s of dormantGroup) appendSessionCard(s);
    }
  }
  els.sessionsList.replaceChildren(frag);

  const drawerTargetId = state.editingSessionId || state.selectedSessionId;
  const drawerSession = isCompactMobile && drawerTargetId
    ? sessions.find((s) => s.conversationId === drawerTargetId)
    : null;

  if (drawerSession) {
    els.sessionDetailDrawer.hidden = false;
    els.sessionDetailDrawer.replaceChildren(buildSessionCardElement(drawerSession, { isDetailDrawer: true }));
  } else {
    els.sessionDetailDrawer.hidden = true;
    els.sessionDetailDrawer.replaceChildren();
  }
}

function renderChannelContextAndTopics() {
  const inTopic = Boolean(state.selectedTopicId);
  const inAll = state.selectedChannel === '__all__';
  els.channelContextBar.hidden = inTopic;

  const filteredTasks = getFilteredTasks();
  const filteredLocks = getFilteredLocks();
  els.tasksTabCount.textContent = String(filteredTasks.length);
  els.locksTabCount.textContent = String(filteredLocks.length);

  if (inTopic) {
    els.topicsView.hidden = true;
    els.tasksView.hidden = true;
    els.locksView.hidden = true;
    els.timelineScroll.hidden = false;
    return;
  }

  if (inAll && state.channelSubView === 'topics') {
    state.channelSubView = 'messages';
  }

  const isMessagesTab = state.channelSubView === 'messages';
  const isTopicsTab = !inAll && state.channelSubView === 'topics';
  const isTasksTab = state.channelSubView === 'tasks';
  const isLocksTab = state.channelSubView === 'locks';

  els.tabViewMessages.textContent = inAll ? '全部消息' : '频道消息';
  els.tabViewMessages.classList.toggle('is-active', isMessagesTab);
  els.tabViewMessages.setAttribute('aria-selected', String(isMessagesTab));

  els.tabViewTopics.hidden = inAll;
  els.tabViewTopics.classList.toggle('is-active', isTopicsTab);
  els.tabViewTopics.setAttribute('aria-selected', String(isTopicsTab));

  els.tabViewTasks.classList.toggle('is-active', isTasksTab);
  els.tabViewTasks.setAttribute('aria-selected', String(isTasksTab));

  els.tabViewLocks.classList.toggle('is-active', isLocksTab);
  els.tabViewLocks.setAttribute('aria-selected', String(isLocksTab));

  if (inAll) {
    els.topicsTabCount.textContent = '0';
    els.channelDescText.textContent = '';
    els.channelDescText.hidden = true;
    els.btnManageChannelMembers.hidden = true;
    els.btnNewTopic.hidden = true;
  } else {
    const channelTopics = state.topics.filter((t) => t.channel === state.selectedChannel);
    const nonArchivedTopics = channelTopics.filter((t) => t.status !== 'archived');
    els.topicsTabCount.textContent = String(nonArchivedTopics.length);

    const chObj = getChannelObj(state.selectedChannel);
    const desc = (chObj?.description || '').trim();
    els.channelDescText.textContent = desc;
    els.channelDescText.title = desc;
    els.channelDescText.hidden = !desc;

    const memberIds = getChannelMemberIds(state.selectedChannel);
    els.btnManageChannelMembers.textContent = `成员 (${memberIds.length})`;
    els.btnManageChannelMembers.hidden = false;
    els.btnNewTopic.hidden = false;
  }
  els.btnNewTask.hidden = false;

  els.topicsView.hidden = !isTopicsTab;
  els.tasksView.hidden = !isTasksTab;
  els.locksView.hidden = !isLocksTab;
  els.timelineScroll.hidden = !isMessagesTab;

  if (isTopicsTab) {
    renderTopicsList();
  } else if (isTasksTab) {
    renderTasksView(filteredTasks);
  } else if (isLocksTab) {
    renderLocksView(filteredLocks);
  }
}

function renderTopicsList() {

  const filterButtons = els.topicStatusFilterGroup.querySelectorAll('[data-topic-status-filter]');
  for (const btn of filterButtons) {
    const active = btn.dataset.topicStatusFilter === state.topicStatusFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  const topics = getFilteredTopics();
  if (topics.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.searchQuery
      ? '没有匹配当前搜索条件的话题'
      : '当前状态下暂无话题，可点击「+ 发起话题」新建讨论线程';
    els.topicsList.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const t of topics) {
    const card = document.createElement('article');
    card.className = 'topic-card';
    card.dataset.topicId = t.topicId;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');

    const head = document.createElement('div');
    head.className = 'topic-card-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'topic-card-title-wrap';

    const titleEl = document.createElement('span');
    titleEl.className = 'topic-card-title';
    titleEl.textContent = t.title;
    titleWrap.appendChild(titleEl);

    const stMeta = topicStatusMeta(t.status);
    const statusBadge = document.createElement('span');
    statusBadge.className = `topic-status-badge ${stMeta.cls}`;
    statusBadge.textContent = stMeta.label;
    titleWrap.appendChild(statusBadge);

    const unread = state.unreadByTopic.get(t.topicId) || 0;
    if (unread > 0) {
      const unreadEl = document.createElement('span');
      unreadEl.className = 'topic-unread-badge';
      unreadEl.textContent = String(unread);
      unreadEl.title = `${unread} 条新消息`;
      titleWrap.appendChild(unreadEl);
    }

    const meta = document.createElement('div');
    meta.className = 'topic-card-meta';
    const msgCountEl = document.createElement('span');
    msgCountEl.textContent = `${t.messageCount || 0} 条消息`;
    const timeEl = document.createElement('span');
    timeEl.textContent = t.lastMessageAt
      ? formatClock(t.lastMessageAt)
      : formatClock(t.updatedAt || t.createdAt);
    meta.append(msgCountEl, timeEl);

    head.append(titleWrap, meta);
    card.appendChild(head);

    const membersRow = document.createElement('div');
    membersRow.className = 'topic-card-members';
    const mIds = Array.isArray(t.memberIds) ? t.memberIds : [];
    if (mIds.length === 0) {
      const noneEl = document.createElement('span');
      noneEl.className = 'panel-meta';
      noneEl.textContent = '暂无指定成员';
      membersRow.appendChild(noneEl);
    } else {
      for (const cid of mIds) {
        const pill = document.createElement('span');
        pill.className = 'topic-member-pill';
        pill.textContent = `@${getSessionAlias(cid)}`;
        pill.title = cid;
        membersRow.appendChild(pill);
      }
    }
    card.appendChild(membersRow);

    const previewEl = document.createElement('div');
    previewEl.className = 'topic-preview';
    if (t.lastMessagePreview) {
      previewEl.textContent = t.lastSenderAlias
        ? `${t.lastSenderAlias}: ${t.lastMessagePreview}`
        : t.lastMessagePreview;
    } else {
      previewEl.textContent = '暂无消息，点击进入话题开始讨论';
    }
    card.appendChild(previewEl);

    if (t.status === 'resolved' && t.resolution) {
      const resEl = document.createElement('div');
      resEl.className = 'topic-resolution-preview';
      resEl.textContent = `结论：${t.resolution}`;
      card.appendChild(resEl);
    }

    card.addEventListener('click', () => {
      openTopic(t.topicId);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openTopic(t.topicId);
      }
    });

    frag.appendChild(card);
  }
  els.topicsList.replaceChildren(frag);
}

function buildTaskCardElement(t) {
  const card = document.createElement('article');
  const classes = ['task-card'];
  if (t.status === 'blocked' || t.isDependencyBlocked) classes.push('is-blocked');
  if (t.status === 'done') classes.push('is-done');
  card.className = classes.join(' ');
  card.dataset.taskId = t.taskId;
  card.draggable = true;
  card.addEventListener('dragstart', (e) => {
    state.draggingTaskId = t.taskId;
    card.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', t.taskId);
      e.dataTransfer.effectAllowed = 'move';
    }
  });
  card.addEventListener('dragend', () => {
    state.draggingTaskId = null;
    card.classList.remove('is-dragging');
    for (const col of els.tasksList.querySelectorAll('.kanban-column.is-drag-over')) {
      col.classList.remove('is-drag-over');
    }
  });

  const titleEl = document.createElement('div');
  titleEl.className = 'task-card-title';
  titleEl.textContent = t.title || t.taskId;
  card.appendChild(titleEl);

  if (t.description) {
    const descEl = document.createElement('div');
    descEl.className = 'task-card-desc';
    descEl.textContent = t.description;
    card.appendChild(descEl);
  }

  const meta = document.createElement('div');
  meta.className = 'task-card-meta';

  const chBadge = document.createElement('button');
  chBadge.type = 'button';
  chBadge.className = 'badge badge-channel';
  chBadge.dataset.channel = t.channel;
  chBadge.textContent = getChannelLabel(t.channel);
  chBadge.title = `切换到频道 ${getChannelLabel(t.channel)} (${t.channel})`;
  chBadge.addEventListener('click', () => {
    selectChannel(t.channel);
  });
  meta.appendChild(chBadge);

  if (t.priority === 'urgent') {
    const urg = document.createElement('span');
    urg.className = 'badge badge-urgent';
    urg.textContent = '紧急';
    meta.appendChild(urg);
  }

  if (t.isDependencyBlocked) {
    const dep = document.createElement('span');
    dep.className = 'badge badge-dep-blocked';
    dep.textContent = '依赖未完成';
    if (Array.isArray(t.blockingTaskIds) && t.blockingTaskIds.length > 0) {
      dep.title = `阻塞依赖：${t.blockingTaskIds.join(', ')}`;
    }
    meta.appendChild(dep);
  }

  const assigneeEl = document.createElement('span');
  assigneeEl.className = 'task-assignee';
  const assigneeLabel = t.assigneeAlias
    ? `@${t.assigneeAlias}`
    : (t.assigneeId ? `@${getSessionAlias(t.assigneeId)}` : '待认领');
  assigneeEl.textContent = assigneeLabel;
  assigneeEl.title = t.assigneeId ? `${assigneeLabel} (${t.assigneeId})` : '尚未指派或认领';
  meta.appendChild(assigneeEl);

  card.appendChild(meta);

  const footer = document.createElement('div');
  footer.className = 'task-card-footer';

  const select = document.createElement('select');
  select.className = 'task-status-select';
  select.dataset.taskId = t.taskId;
  select.setAttribute('aria-label', `更新任务 ${t.title} 状态`);
  const inFlight = state.updatingTaskIds.has(t.taskId) || state.deletingTaskIds.has(t.taskId);
  select.disabled = inFlight;
  for (const col of TASK_COLUMNS) {
    const opt = document.createElement('option');
    opt.value = col.status;
    opt.textContent = col.label;
    select.appendChild(opt);
  }
  select.value = TASK_COLUMNS.some((c) => c.status === t.status) ? t.status : 'todo';
  select.addEventListener('change', (e) => {
    updateTaskStatusFromUi(t.taskId, e.target.value);
  });

  const footerActions = document.createElement('div');
  footerActions.className = 'task-card-actions';

  if (t.status !== 'done') {
    const nextStatus = t.status === 'in_progress' ? 'done' : 'in_progress';
    const advBtn = document.createElement('button');
    advBtn.type = 'button';
    advBtn.className = 'btn btn-xs btn-primary btn-advance-task';
    advBtn.dataset.taskId = t.taskId;
    advBtn.textContent = t.status === 'in_progress' ? '✓ 完成' : '▶ 开始';
    advBtn.title = t.status === 'in_progress' ? '快速流转到已完成' : '快速流转到进行中';
    advBtn.disabled = inFlight;
    advBtn.addEventListener('click', () => {
      updateTaskStatusFromUi(t.taskId, nextStatus);
    });
    footerActions.appendChild(advBtn);
  }

  const dispatchBtn = document.createElement('button');
  dispatchBtn.type = 'button';
  dispatchBtn.className = 'btn btn-xs btn-ghost btn-dispatch-task';
  dispatchBtn.dataset.taskId = t.taskId;
  dispatchBtn.textContent = '📣 派发';
  dispatchBtn.title = '填入底部调度栏定向派发通知';
  dispatchBtn.disabled = inFlight;
  dispatchBtn.addEventListener('click', () => {
    dispatchTaskToComposer(t);
  });
  footerActions.appendChild(dispatchBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-xs btn-ghost-danger btn-delete-task';
  delBtn.dataset.taskId = t.taskId;
  delBtn.textContent = state.deletingTaskIds.has(t.taskId) ? '删除中…' : '删除';
  delBtn.disabled = inFlight;
  delBtn.addEventListener('click', () => {
    deleteTaskFromUi(t.taskId);
  });
  footerActions.appendChild(delBtn);

  footer.append(select, footerActions);
  card.appendChild(footer);
  return card;
}

function createTasksEmptyActionsRow() {
  const row = document.createElement('div');
  row.className = 'tasks-empty-actions';

  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.className = 'btn btn-xs btn-primary btn-empty-new-task';
  newBtn.textContent = '+ 新建任务';
  newBtn.addEventListener('click', () => openTaskModal());

  const pbBtn = document.createElement('button');
  pbBtn.type = 'button';
  pbBtn.className = 'btn btn-xs btn-ghost btn-empty-playbook';
  pbBtn.textContent = '⚡ 从协作剧本一键生成';
  pbBtn.addEventListener('click', () => openPlaybookModal());

  row.append(newBtn, pbBtn);
  return row;
}

function renderTasksView(filteredTasks = getFilteredTasks()) {
  const filterButtons = els.taskStatusFilterGroup.querySelectorAll('[data-task-status-filter]');
  for (const btn of filterButtons) {
    const active = btn.dataset.taskStatusFilter === state.taskStatusFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  const isNarrow = window.innerWidth < 900;
  els.tasksEmptyBanner.hidden = isNarrow || filteredTasks.length > 0;

  if (isNarrow && filteredTasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const textDiv = document.createElement('div');
    textDiv.textContent = state.searchQuery
      ? '没有匹配当前搜索条件的任务'
      : '暂无协同任务，可新建任务或从协作剧本一键生成';
    empty.appendChild(textDiv);
    if (!state.searchQuery) {
      empty.appendChild(createTasksEmptyActionsRow());
    }
    els.tasksList.replaceChildren(empty);
    return;
  }

  const visibleCols = (isNarrow && state.taskStatusFilter !== 'all')
    ? TASK_COLUMNS.filter((c) => c.status === state.taskStatusFilter)
    : TASK_COLUMNS;

  const frag = document.createDocumentFragment();
  let renderedAny = false;
  for (const col of visibleCols) {
    const colTasks = filteredTasks.filter((t) => (t.status || 'todo') === col.status);
    if (isNarrow && state.taskStatusFilter === 'all' && colTasks.length === 0) {
      continue;
    }
    renderedAny = true;
    const colEl = document.createElement('section');
    colEl.className = 'kanban-column';
    colEl.dataset.taskStatus = col.status;

    colEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      colEl.classList.add('is-drag-over');
    });
    colEl.addEventListener('dragleave', (e) => {
      if (!colEl.contains(e.relatedTarget)) {
        colEl.classList.remove('is-drag-over');
      }
    });
    colEl.addEventListener('drop', (e) => {
      e.preventDefault();
      colEl.classList.remove('is-drag-over');
      const taskId = e.dataTransfer?.getData('text/plain') || state.draggingTaskId;
      state.draggingTaskId = null;
      if (!taskId) return;
      const existing = state.tasks.find((item) => item.taskId === taskId);
      if (existing && existing.status === col.status) return;
      updateTaskStatusFromUi(taskId, col.status);
    });

    const colHead = document.createElement('div');
    colHead.className = 'kanban-col-header';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = col.label;
    const countSpan = document.createElement('span');
    countSpan.className = 'count-pill';
    countSpan.textContent = String(colTasks.length);
    colHead.append(titleSpan, countSpan);

    const colBody = document.createElement('div');
    colBody.className = 'kanban-col-body';
    if (colTasks.length === 0) {
      const emptyCol = document.createElement('div');
      emptyCol.className = 'kanban-col-empty';
      emptyCol.textContent = '暂无任务';
      colBody.appendChild(emptyCol);
    } else {
      for (const task of colTasks) {
        colBody.appendChild(buildTaskCardElement(task));
      }
    }

    colEl.append(colHead, colBody);
    frag.appendChild(colEl);
  }

  if (!renderedAny) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const textDiv = document.createElement('div');
    textDiv.textContent = '当前筛选状态下暂无任务';
    empty.append(textDiv, createTasksEmptyActionsRow());
    els.tasksList.replaceChildren(empty);
    return;
  }

  els.tasksList.replaceChildren(frag);
}

function formatLockTtl(lock) {
  let sec = Number(lock?.remainingSec);
  if (!Number.isFinite(sec)) {
    sec = Math.max(0, Math.ceil(((Number(lock?.expiresAt) || 0) - (state.serverTime || Date.now())) / 1000));
  }
  sec = Math.max(0, Math.round(sec));
  if (sec >= 60) {
    return `剩余 ${Math.floor(sec / 60)}分`;
  }
  return `剩余 ${sec}秒`;
}

function renderLocksView(filteredLocks = getFilteredLocks()) {
  if (filteredLocks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const textDiv = document.createElement('div');
    textDiv.textContent = state.searchQuery
      ? '没有匹配当前搜索条件的活跃文件锁'
      : '当前暂无活跃文件锁（可点击下方按钮人工上锁，或由会话调用 sync_lock 锁定）';
    empty.appendChild(textDiv);
    if (!state.searchQuery) {
      const btnRow = document.createElement('div');
      btnRow.className = 'tasks-empty-actions';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-xs btn-primary btn-empty-new-lock';
      addBtn.textContent = '🔒 + 新增人工文件保护锁';
      addBtn.addEventListener('click', () => openLockModal());
      btnRow.appendChild(addBtn);
      empty.appendChild(btnRow);
    }
    els.locksList.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const lock of filteredLocks) {
    const isAdvisory = lock.mode === 'advisory';
    const isHuman = Boolean(lock.isHumanLock || lock.ownerId === 'human-ui');
    const card = document.createElement('article');
    card.className = `lock-card ${isAdvisory ? 'is-advisory' : 'is-exclusive'}${isHuman ? ' is-human-lock' : ''}`;
    card.dataset.lockId = lock.lockId;

    const head = document.createElement('div');
    head.className = 'lock-card-head';

    const patternWrap = document.createElement('div');
    patternWrap.className = 'lock-pattern-wrap';

    const patternEl = document.createElement('code');
    patternEl.className = 'lock-pattern';
    patternEl.textContent = lock.pathPattern || '';

    const modePill = document.createElement('span');
    modePill.className = `badge lock-mode-pill ${isAdvisory ? 'is-advisory' : 'is-exclusive'}`;
    modePill.textContent = isAdvisory ? '建议预警' : '独占拦截';

    patternWrap.append(patternEl, modePill);

    const releasing = state.releasingLockIds.has(lock.lockId);
    const releaseBtn = document.createElement('button');
    releaseBtn.type = 'button';
    releaseBtn.className = 'btn btn-xs btn-ghost-danger btn-release-lock';
    releaseBtn.dataset.lockId = lock.lockId;
    releaseBtn.textContent = releasing ? '解锁中…' : '强制解锁';
    releaseBtn.disabled = releasing;
    releaseBtn.addEventListener('click', () => {
      releaseLockFromUi(lock.lockId);
    });

    head.append(patternWrap, releaseBtn);
    card.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'lock-card-meta';

    const ownerGroup = document.createElement('div');
    ownerGroup.className = 'lock-owner-group';

    const matchedSess = state.sessions.find((s) => s.conversationId === lock.ownerId);
    const ownerAlias = document.createElement('span');
    ownerAlias.className = 'msg-sender-alias';
    ownerAlias.textContent = isHuman
      ? `@${lock.ownerAlias || '人工保护'}`
      : `@${lock.ownerAlias || matchedSess?.alias || getSessionAlias(lock.ownerId)}`;
    ownerGroup.appendChild(ownerAlias);

    if (isHuman) {
      const humanBadge = document.createElement('span');
      humanBadge.className = 'badge badge-human-lock';
      humanBadge.textContent = '🛡 人工保护';
      ownerGroup.appendChild(humanBadge);
    } else {
      const stateSource = matchedSess || {
        runState: lock.ownerRunState || 'idle',
        status: (
          lock.ownerRunState === 'running' ||
          lock.ownerRunState === 'watching' ||
          lock.ownerRunState === 'cli_ready'
        ) ? 'online' : 'idle',
      };
      const stMeta = sessionStateMeta(stateSource);
      const stBadge = document.createElement('span');
      stBadge.className = `status-badge ${stMeta.cls}`;
      stBadge.textContent = stMeta.label;
      ownerGroup.appendChild(stBadge);
    }

    if (lock.channel) {
      const chBadge = document.createElement('span');
      chBadge.className = 'badge badge-channel';
      chBadge.dataset.channel = lock.channel;
      chBadge.textContent = getChannelLabel(lock.channel);
      chBadge.title = `${getChannelLabel(lock.channel)} (${lock.channel})`;
      ownerGroup.appendChild(chBadge);
    }

    const ttlEl = document.createElement('span');
    ttlEl.className = 'lock-ttl';
    ttlEl.textContent = formatLockTtl(lock);
    if (lock.expiresAt) {
      ttlEl.title = `到期时间：${formatFullDateTime(lock.expiresAt)}`;
    }

    meta.append(ownerGroup, ttlEl);
    card.appendChild(meta);

    if (lock.reason) {
      const reasonEl = document.createElement('div');
      reasonEl.className = 'lock-reason';
      reasonEl.textContent = `原因：${lock.reason}`;
      card.appendChild(reasonEl);
    }

    frag.appendChild(card);
  }
  els.locksList.replaceChildren(frag);
}

function renderTopicThreadHeader() {
  const topic = getSelectedTopic();
  const visible = Boolean(state.selectedTopicId);
  els.topicThreadHeader.hidden = !visible;

  if (!visible) {
    els.topicResolutionBanner.hidden = true;
    els.topicResolutionBanner.textContent = '';
    els.topicResolveBar.hidden = true;
    return;
  }

  const title = topic?.title || state.selectedTopicId;
  const status = topic?.status || 'open';
  const stMeta = topicStatusMeta(status);
  const memberIds = Array.isArray(topic?.memberIds) ? topic.memberIds : [];

  els.topicThreadTitle.textContent = title;
  els.topicThreadStatus.className = `topic-status-badge ${stMeta.cls}`;
  els.topicThreadStatus.textContent = stMeta.label;

  const memberFrag = document.createDocumentFragment();
  if (memberIds.length === 0) {
    const emptyHint = document.createElement('span');
    emptyHint.className = 'panel-meta';
    emptyHint.textContent = '暂无指定成员';
    memberFrag.appendChild(emptyHint);
  } else {
    for (const cid of memberIds) {
      const pill = document.createElement('span');
      pill.className = 'topic-member-pill';
      pill.textContent = `@${getSessionAlias(cid)}`;
      pill.title = cid;
      memberFrag.appendChild(pill);
    }
  }
  els.topicThreadMembers.replaceChildren(memberFrag);

  els.btnManageTopicMembers.textContent = `成员 (${memberIds.length})`;
  els.btnResolveTopic.hidden = status !== 'open';
  els.btnReopenTopic.hidden = status === 'open';
  els.btnArchiveTopic.hidden = status === 'archived';

  els.btnManageTopicMembers.disabled = state.topicActionInFlight;
  els.btnResolveTopic.disabled = state.topicActionInFlight;
  els.btnReopenTopic.disabled = state.topicActionInFlight;
  els.btnArchiveTopic.disabled = state.topicActionInFlight;
  els.btnConfirmResolve.disabled = state.topicActionInFlight;
  els.btnCancelResolve.disabled = state.topicActionInFlight;

  if (status === 'resolved' && topic?.resolution) {
    els.topicResolutionBanner.textContent = `已解决结论：${topic.resolution}`;
    els.topicResolutionBanner.hidden = false;
  } else {
    els.topicResolutionBanner.textContent = '';
    els.topicResolutionBanner.hidden = true;
  }

  els.topicResolveBar.hidden = !(status === 'open' && state.resolveBarOpen);
}

function buildDeliveryBadge(m) {
  if (m.kind === 'file_edit' || !m.delivery || typeof m.delivery !== 'object') {
    return null;
  }
  const d = m.delivery;
  const totalRecipients = Number(d.totalRecipients || 0);
  const deliveredCount = Number(d.deliveredCount || 0);
  let text = '';
  let variant = '';

  if (d.state === 'delivered') {
    text = totalRecipients > 1 ? `✓ 已送达 ${deliveredCount}/${totalRecipients}` : '✓ 已送达';
    variant = 'delivery-delivered';
  } else if (d.state === 'partial') {
    text = `部分送达 ${deliveredCount}/${totalRecipients}`;
    variant = 'delivery-partial';
  } else if (d.state === 'pending_wakeup') {
    text = '投递中（值守/执行）';
    variant = 'delivery-pending';
  } else if (d.state === 'queued_idle') {
    text = '待唤醒（目标已空闲）';
    variant = 'delivery-idle';
  } else if (d.state === 'no_recipients') {
    if (d.notInScope) {
      text = '目标未入群/话题';
      variant = 'delivery-warn';
    } else if (m.senderId === 'human-ui') {
      text = '暂无接收会话';
      variant = 'delivery-warn';
    } else {
      return null;
    }
  } else {
    return null;
  }

  const badge = document.createElement('span');
  badge.className = `badge badge-delivery ${variant}`;
  badge.textContent = text;
  const delivered = Array.isArray(d.deliveredAliases) && d.deliveredAliases.length > 0
    ? d.deliveredAliases.join('、')
    : '无';
  const pending = Array.isArray(d.pendingAliases) && d.pendingAliases.length > 0
    ? d.pendingAliases.join('、')
    : '无';
  badge.title = d.state === 'no_recipients' && d.notInScope
    ? `已送达：${delivered} / 待接收：${pending}（目标未加入当前频道或话题）`
    : `已送达：${delivered} / 待接收：${pending}`;
  return badge;
}

function appendMentionsDom(text, parent) {
  const re = /(^|[\s(（\[【])(@[A-Za-z0-9_\u4e00-\u9fa5-]{1,48})/g;
  let lastIdx = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const prefix = match[1] || '';
    const mention = match[2];
    const start = match.index + prefix.length;
    if (start > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, start)));
    }
    const span = document.createElement('span');
    span.className = 'md-mention';
    span.textContent = mention;
    parent.appendChild(span);
    lastIdx = start + mention.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function appendInlineMarkdownDom(text, parent) {
  const input = String(text ?? '');
  let i = 0;
  let plain = '';
  const flushPlain = () => {
    if (!plain) return;
    appendMentionsDom(plain, parent);
    plain = '';
  };
  while (i < input.length) {
    if (input[i] === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i + 1) {
        flushPlain();
        const code = document.createElement('code');
        code.className = 'md-inline-code';
        code.textContent = input.slice(i + 1, end);
        parent.appendChild(code);
        i = end + 1;
        continue;
      }
    }
    if (input[i] === '*' && input[i + 1] === '*') {
      const end = input.indexOf('**', i + 2);
      if (end > i + 2) {
        flushPlain();
        const strong = document.createElement('strong');
        appendMentionsDom(input.slice(i + 2, end), strong);
        parent.appendChild(strong);
        i = end + 2;
        continue;
      }
    }
    plain += input[i];
    i += 1;
  }
  flushPlain();
}

function renderTextSegmentDom(segmentText, container) {
  const lines = segmentText.split(/\r?\n/);
  let listEl = null;
  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const bulletMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      if (!listEl) {
        listEl = document.createElement('ul');
        listEl.className = 'md-list';
      }
      const li = document.createElement('li');
      appendInlineMarkdownDom(bulletMatch[1], li);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    if (!line) {
      if (idx > 0 && idx < lines.length - 1) {
        const spacer = document.createElement('div');
        spacer.className = 'md-blank-line';
        container.appendChild(spacer);
      }
      continue;
    }
    const lineEl = document.createElement('div');
    lineEl.className = 'md-line';
    appendInlineMarkdownDom(line, lineEl);
    container.appendChild(lineEl);
  }
  flushList();
}

function renderMessageBodyDom(text, container) {
  container.replaceChildren();
  const raw = String(text ?? '');
  if (!raw) return;
  const fenceRe = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      renderTextSegmentDom(raw.slice(lastIdx, match.index), container);
    }
    const lang = (match[1] || '').trim();
    const codeText = match[2].replace(/\r?\n$/, '');
    const block = document.createElement('div');
    block.className = 'md-code-block';

    const head = document.createElement('div');
    head.className = 'md-code-header';

    const langEl = document.createElement('span');
    langEl.className = 'md-code-lang';
    langEl.textContent = lang || 'code';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-xs btn-ghost md-code-copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const copied = await copyTextBestEffort(codeText);
      if (copied) {
        showToast('已复制代码到剪贴板', 'success');
      } else {
        openCopyFallbackModal('复制代码片段', codeText);
      }
    });

    head.append(langEl, copyBtn);

    const pre = document.createElement('pre');
    pre.className = 'md-pre';
    const codeEl = document.createElement('code');
    codeEl.textContent = codeText;
    pre.appendChild(codeEl);

    block.append(head, pre);
    container.appendChild(block);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < raw.length) {
    renderTextSegmentDom(raw.slice(lastIdx), container);
  }
}

function buildAckBar(m) {
  const acks = Array.isArray(m.acks) ? m.acks : [];
  if (!m.requireAck && acks.length === 0) return null;

  const bar = document.createElement('div');
  bar.className = 'ack-bar';

  const summary = document.createElement('div');
  summary.className = 'ack-summary';

  let statusText = '⏳ 待确认';
  let statusCls = 'is-pending';
  if (acks.some((a) => a.status === 'blocked')) {
    statusText = '⛔ 已阻塞';
    statusCls = 'is-blocked';
  } else if (acks.some((a) => a.status === 'done')) {
    statusText = '✔ 已完成';
    statusCls = 'is-done';
  } else if (acks.some((a) => a.status === 'ack')) {
    statusText = '✓ 已确认';
    statusCls = 'is-ack';
  }

  const pill = document.createElement('span');
  pill.className = `ack-status-pill ${statusCls}`;
  pill.textContent = statusText;
  summary.appendChild(pill);

  for (const a of acks) {
    const tag = document.createElement('span');
    tag.className = 'ack-peer-tag';
    const icon = a.status === 'done' ? '✔' : (a.status === 'blocked' ? '⛔' : '✓');
    const notePart = a.note ? ` (${a.note})` : '';
    const who = a.alias || (a.conversationId ? a.conversationId.slice(0, 6) : 'peer');
    tag.textContent = `@${who} ${icon}${notePart}`;
    tag.title = `状态: ${a.status}${a.note ? ` | 备注: ${a.note}` : ''}`;
    summary.appendChild(tag);
  }

  const actions = document.createElement('div');
  actions.className = 'ack-actions';
  const inFlight = state.ackingSeqs.has(m.seq);

  const ackBtn = document.createElement('button');
  ackBtn.type = 'button';
  ackBtn.className = 'btn btn-xs btn-ghost btn-msg-ack';
  ackBtn.dataset.seq = String(m.seq);
  ackBtn.dataset.ackStatus = 'ack';
  ackBtn.textContent = '确认';
  ackBtn.disabled = inFlight;
  ackBtn.addEventListener('click', () => ackMessageFromUi(m.seq, 'ack'));

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'btn btn-xs btn-ghost btn-msg-ack';
  doneBtn.dataset.seq = String(m.seq);
  doneBtn.dataset.ackStatus = 'done';
  doneBtn.textContent = '完成';
  doneBtn.disabled = inFlight;
  doneBtn.addEventListener('click', () => ackMessageFromUi(m.seq, 'done'));

  actions.append(ackBtn, doneBtn);
  bar.append(summary, actions);
  return bar;
}

function renderSearchBanner() {
  const q = state.searchQuery.trim();
  const inMessagesOrTopic = Boolean(state.selectedTopicId) || state.channelSubView === 'messages';
  const active = Boolean(q && state.searchResult && state.searchResult.query === q && inMessagesOrTopic);
  if (!active) {
    els.searchResultBanner.hidden = true;
    els.searchResultText.textContent = '';
    return;
  }
  const modeLabel = state.searchResult.mode === 'fts5' ? 'FTS5' : '模糊';
  els.searchResultText.textContent = `全库检索 (${modeLabel})：命中 ${state.searchResult.total} 条`;
  els.searchResultBanner.hidden = false;
}

function isOnboardingVisible() {
  if (state.onboardingForcedOpen) return true;
  if (state.uiPrefs?.onboardingDismissed) return false;
  return !state.selectedTopicId && state.channelSubView === 'messages';
}

function renderOnboardingCard() {
  const show = isOnboardingVisible();
  els.onboardingCard.hidden = !show;
  if (!show) {
    els.onboardingCard.classList.remove('is-cheatsheet-open');
    return;
  }
  els.onboardingCard.classList.toggle('is-cheatsheet-open', Boolean(state.cheatsheetExpanded));

  const total = state.sessions.length;
  const online = state.sessions.filter((s) => s.status === 'online').length;
  const watching = state.sessions.filter((s) => s.runState === 'watching').length;
  const cliReady = state.sessions.filter((s) => s.runState === 'cli_ready').length;
  const cliRunning = state.sessions.filter((s) => s.runtime === 'cli' && s.runState === 'running').length;
  const idle = state.sessions.filter((s) => s.runState === 'idle').length;
  const unnamed = state.sessions.filter((s) => (s.alias || '').startsWith('sess-')).length;
  const wsGroups = state.channels.filter((c) => c.name && c.name.startsWith('ws:')).length;
  const customGroups = state.channels.filter(
    (c) => c.name && c.name !== 'global' && !c.name.startsWith('ws:')
  ).length;
  const autoReadyCount = watching + cliReady + cliRunning;

  let tip = '';
  if (total === 0) {
    tip = '建议：点下方「🚀 一键拉起后台 agy CLI 协同终端」即可免值守启动协同，或接入现有桌面/CLI 会话。';
  } else if (unnamed > 0) {
    tip = `建议：检测到 ${unnamed} 个未设角色会话（sess-*），可在左侧会话卡片点击「设角色」或直接拉起带角色的 CLI 终端。`;
  } else if (autoReadyCount === 0 && idle > 0) {
    tip = `建议：当前有 ${idle} 个已空闲会话尚未开启自动唤醒，可一键拉起或接管 agy CLI 终端实现免值守秒级响应。`;
  } else if (state.tasks.length === 0 && total >= 2) {
    tip = `建议：已有 ${total} 个会话就绪，点「⚡ 打开协作剧本」一键生成分工话题与任务看板。`;
  } else {
    tip = `建议：协同状态良好（${cliReady + cliRunning} 个 CLI 托管 · ${watching} 个桌面值守），可用下方快捷指令派单或上人工保护锁。`;
  }

  const groupDesc = customGroups > 0
    ? `${wsGroups} 个工作区分组 + ${customGroups} 个自定义群聊`
    : `${wsGroups} 个工作区分组`;
  els.onboardingLiveDiag.textContent =
    `实时诊断：共 ${total} 个会话（在线 ${online} · CLI就绪 ${cliReady} · 值守 ${watching} · 待设角色 ${unnamed} · ${groupDesc}）。${tip}`;

  els.btnToggleCheatsheet.setAttribute('aria-expanded', String(state.cheatsheetExpanded));
  els.btnToggleCheatsheet.textContent = state.cheatsheetExpanded
    ? '📖 常用对话口令（点一下复制） ▴'
    : '📖 常用对话口令（点一下复制） ▾';
  els.onboardingCheatsheetBody.hidden = !state.cheatsheetExpanded;
}

async function setUiPref(key, value) {
  const boolVal = Boolean(value);
  if (state.uiPrefs) {
    state.uiPrefs[key] = boolVal;
  }
  if (key === 'onboardingDismissed' && boolVal) {
    state.onboardingForcedOpen = false;
  }
  renderAll();
  try {
    const res = await app.callServerTool({
      name: 'app_set_ui_pref',
      arguments: { key, value: boolVal },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '保存界面偏好失败');
    }
    const sc = res?.structuredContent;
    if (sc?.uiPrefs && typeof sc.uiPrefs === 'object') {
      state.uiPrefs = {
        onboardingDismissed: Boolean(sc.uiPrefs.onboardingDismissed),
        collapseFileEdits: sc.uiPrefs.collapseFileEdits !== false,
        hideBlankIdleSessions: Boolean(sc.uiPrefs.hideBlankIdleSessions),
        fxEnabled: sc.uiPrefs.fxEnabled !== false,
      };
    } else if (sc?.snapshot) {
      applySnapshot(sc.snapshot);
      return;
    }
    renderAll();
  } catch (err) {
    showToast(`保存偏好失败：${err instanceof Error ? err.message : String(err)}`, 'warning');
  }
}

function buildMessageCardElement(m, { canModelContext, canSendMessage }) {
  const card = document.createElement('article');
  const classes = ['msg-card'];
  if (m.priority === 'urgent') classes.push('is-urgent');
  if (m.kind === 'file_edit') classes.push('is-file-edit');
  if (m.kind === 'conflict') classes.push('is-conflict');
  if (m.senderId === 'human-ui') classes.push('is-human');
  if (!state.animatedMsgSeqs.has(m.seq)) {
    classes.push('is-entering');
    state.animatedMsgSeqs.add(m.seq);
    if (state.animatedMsgSeqs.size > 500) {
      const firstKey = state.animatedMsgSeqs.values().next().value;
      if (firstKey !== undefined) state.animatedMsgSeqs.delete(firstKey);
    }
  }
  card.className = classes.join(' ');
  card.dataset.seq = String(m.seq);

  const header = document.createElement('div');
  header.className = 'msg-header';

  const senderGroup = document.createElement('div');
  senderGroup.className = 'msg-sender-group';

  const matchedSession = state.sessions.find(
    (s) => s.conversationId === m.senderId || (m.senderAlias && s.alias === m.senderAlias)
  );
  const aliasEl = document.createElement('span');
  aliasEl.className = 'msg-sender-alias';
  aliasEl.textContent = m.senderAlias || '未知会话';
  if (matchedSession) {
    const isActiveSender = state.selectedSessionId === matchedSession.conversationId;
    aliasEl.classList.add('is-clickable');
    if (isActiveSender) aliasEl.classList.add('is-selected');
    aliasEl.setAttribute('role', 'button');
    aliasEl.tabIndex = 0;
    aliasEl.title = isActiveSender
      ? `点击取消筛选会话：${matchedSession.alias}`
      : `点击筛选会话：${matchedSession.alias}`;
    aliasEl.addEventListener('click', () => {
      toggleSessionSelection(matchedSession);
    });
    aliasEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSessionSelection(matchedSession);
      }
    });
  }

  const idEl = document.createElement('span');
  idEl.className = 'msg-sender-id';
  idEl.textContent = m.senderId === 'human-ui' ? '人工' : (m.senderId || '').slice(0, 6);

  const badges = document.createElement('span');
  badges.className = 'msg-badges';

  const chBadge = document.createElement('button');
  chBadge.type = 'button';
  chBadge.className = 'badge badge-channel';
  chBadge.dataset.channel = m.channel;
  const chLabel = getChannelLabel(m.channel);
  chBadge.textContent = chLabel;
  chBadge.title = `切换到频道 ${chLabel} (${m.channel})`;
  chBadge.addEventListener('click', () => {
    selectChannel(m.channel);
  });
  badges.appendChild(chBadge);

  if (m.topicId && !state.selectedTopicId) {
    const topicBadge = document.createElement('button');
    topicBadge.type = 'button';
    topicBadge.className = 'badge badge-topic';
    topicBadge.dataset.topicId = m.topicId;
    topicBadge.textContent = `💬 ${m.topicTitle || m.topicId}`;
    topicBadge.title = `进入话题：${m.topicTitle || m.topicId}`;
    topicBadge.addEventListener('click', () => {
      openTopic(m.topicId);
    });
    badges.appendChild(topicBadge);
  }

  const kMeta = kindLabel(m.kind);
  const kindBadge = document.createElement('span');
  kindBadge.className = `badge ${kMeta.cls}`.trim();
  kindBadge.textContent = kMeta.text;
  badges.appendChild(kindBadge);

  if (m.priority === 'urgent') {
    const urgBadge = document.createElement('span');
    urgBadge.className = 'badge badge-urgent';
    urgBadge.textContent = '紧急';
    badges.appendChild(urgBadge);
  }

  if (m.requireAck) {
    const reqAckBadge = document.createElement('span');
    reqAckBadge.className = 'badge badge-require-ack';
    reqAckBadge.textContent = '需回执';
    badges.appendChild(reqAckBadge);
  }

  if (m.toSession) {
    const toBadge = document.createElement('span');
    toBadge.className = 'badge badge-direct';
    toBadge.textContent = `@定向 ${m.toSession}`;
    badges.appendChild(toBadge);
  }

  const deliveryBadge = buildDeliveryBadge(m);
  if (deliveryBadge) {
    badges.appendChild(deliveryBadge);
  }

  senderGroup.append(aliasEl, idEl, badges);

  const timeEl = document.createElement('span');
  timeEl.className = 'msg-time';
  timeEl.textContent = `#${m.seq} · ${formatClock(m.createdAt)}`;
  timeEl.title = formatFullDateTime(m.createdAt);

  header.append(senderGroup, timeEl);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'msg-body';
  renderMessageBodyDom(m.body || '', bodyEl);

  const ackBar = buildAckBar(m);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  if (canModelContext) {
    const ctxBtn = document.createElement('button');
    ctxBtn.type = 'button';
    ctxBtn.className = 'btn btn-xs btn-ghost';
    ctxBtn.textContent = '挂为上下文';
    ctxBtn.addEventListener('click', () => attachMessageAsContext(m, ctxBtn));
    actions.appendChild(ctxBtn);
  }

  if (canSendMessage) {
    const pushBtn = document.createElement('button');
    pushBtn.type = 'button';
    pushBtn.className = 'btn btn-xs btn-ghost';
    pushBtn.textContent = '推入当前会话';
    pushBtn.addEventListener('click', () => pushMessageToConversation(m, pushBtn));
    actions.appendChild(pushBtn);
  }

  const replyBtn = document.createElement('button');
  replyBtn.type = 'button';
  replyBtn.className = 'btn btn-xs btn-ghost';
  replyBtn.textContent = '@回复';
  replyBtn.addEventListener('click', () => {
    focusReplyTo(m.senderAlias || m.senderId, m.channel);
  });
  actions.appendChild(replyBtn);

  if (m.kind !== 'file_edit') {
    const toTaskBtn = document.createElement('button');
    toTaskBtn.type = 'button';
    toTaskBtn.className = 'btn btn-xs btn-ghost btn-msg-to-task';
    toTaskBtn.textContent = '📌 转为任务';
    toTaskBtn.title = '将该消息内容转为看板任务';
    toTaskBtn.addEventListener('click', () => openTaskModalFromMessage(m));

    const toTopicBtn = document.createElement('button');
    toTopicBtn.type = 'button';
    toTopicBtn.className = 'btn btn-xs btn-ghost btn-msg-to-topic';
    toTopicBtn.textContent = '💬 发起话题';
    toTopicBtn.title = '基于该消息发起专题讨论话题';
    toTopicBtn.addEventListener('click', () => openTopicModalFromMessage(m));

    actions.append(toTaskBtn, toTopicBtn);
  }

  if (ackBar) {
    card.append(header, bodyEl, ackBar, actions);
  } else {
    card.append(header, bodyEl, actions);
  }
  return card;
}

function buildFileEditFoldCard(run, { canModelContext, canSendMessage }) {
  const foldKey = String(run[0].seq);
  const expanded = state.expandedFoldKeys.has(foldKey);

  const card = document.createElement('article');
  card.className = `file-edit-fold-card${expanded ? ' is-expanded' : ''}`;
  card.dataset.foldKey = foldKey;

  const head = document.createElement('div');
  head.className = 'file-edit-fold-head';

  const summary = document.createElement('div');
  summary.className = 'file-edit-fold-summary';

  const badge = document.createElement('span');
  badge.className = 'badge badge-file';
  badge.textContent = '文件刷屏折叠';

  const authors = Array.from(new Set(run.map((m) => m.senderAlias).filter(Boolean)));
  const authorLabel = authors.length > 0 ? ` · ${authors.slice(0, 3).join('、')}${authors.length > 3 ? '等' : ''}` : '';
  const textSpan = document.createElement('span');
  textSpan.textContent = `📝 连续 ${run.length} 次文件编辑记录${authorLabel}`;

  const rangeSpan = document.createElement('span');
  rangeSpan.className = 'msg-time';
  rangeSpan.textContent = `#${run[0].seq}-#${run[run.length - 1].seq}`;

  summary.append(badge, textSpan, rangeSpan);

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn btn-xs btn-ghost btn-toggle-fold';
  toggleBtn.textContent = expanded ? '[收起]' : '[展开明细]';
  toggleBtn.setAttribute('aria-expanded', String(expanded));

  const toggleFold = () => {
    if (state.expandedFoldKeys.has(foldKey)) {
      state.expandedFoldKeys.delete(foldKey);
    } else {
      state.expandedFoldKeys.add(foldKey);
    }
    renderTimeline();
  };

  head.addEventListener('click', toggleFold);
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFold();
  });

  head.append(summary, toggleBtn);
  card.appendChild(head);

  if (expanded) {
    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'file-edit-fold-items';
    for (const m of run) {
      itemsWrap.appendChild(buildMessageCardElement(m, { canModelContext, canSendMessage }));
    }
    card.appendChild(itemsWrap);
  }

  return card;
}

function renderTimeline({ scrollToBottom = false } = {}) {
  renderSearchBanner();
  const prevScrollTop = els.timelineScroll.scrollTop;
  const selectedSession = getSelectedSession();
  const activeTopic = getSelectedTopic();
  const inTopicsList = !state.selectedTopicId && state.selectedChannel !== '__all__' && state.channelSubView === 'topics';
  const inTasksView = !state.selectedTopicId && state.channelSubView === 'tasks';
  const inLocksView = !state.selectedTopicId && state.channelSubView === 'locks';
  const messages = getFilteredMessages();

  if (inTopicsList) {
    els.messagesCount.textContent = String(getFilteredTopics().length);
  } else if (inTasksView) {
    els.messagesCount.textContent = String(getFilteredTasks().length);
  } else if (inLocksView) {
    els.messagesCount.textContent = String(getFilteredLocks().length);
  } else {
    els.messagesCount.textContent = String(messages.length);
  }

  const hideFilters = inTopicsList || inTasksView || inLocksView;
  els.kindFilterGroup.hidden = hideFilters;
  const collapseEdits = state.uiPrefs?.collapseFileEdits !== false;
  els.btnFoldEdits.hidden = hideFilters;
  els.btnFoldEdits.classList.toggle('is-active', collapseEdits);
  els.btnFoldEdits.setAttribute('aria-pressed', String(collapseEdits));

  if (state.selectedTopicId) {
    const chLabel = getChannelLabel(activeTopic?.channel || state.selectedChannel);
    els.timelineMeta.textContent = `${chLabel} · 话题：${activeTopic?.title || state.selectedTopicId}`;
  } else if (inTasksView) {
    const scope = state.selectedChannel === '__all__' ? '全部频道' : getChannelLabel(state.selectedChannel);
    els.timelineMeta.textContent = `${scope} · 任务看板`;
  } else if (inLocksView) {
    const scope = state.selectedChannel === '__all__' ? '全部频道' : getChannelLabel(state.selectedChannel);
    els.timelineMeta.textContent = `${scope} · 文件锁`;
  } else if (state.selectedChannel === '__all__') {
    els.timelineMeta.textContent = '全频道汇总视图';
  } else if (inTopicsList) {
    els.timelineMeta.textContent = `${getChannelLabel(state.selectedChannel)} · 话题列表`;
  } else {
    els.timelineMeta.textContent = `当前频道：${getChannelLabel(state.selectedChannel)}`;
  }

  if (selectedSession) {
    const shortId = selectedSession.shortId || selectedSession.conversationId.slice(0, 6);
    els.sessionFilterText.textContent = `已筛选会话：${selectedSession.alias || shortId} (${shortId})`;
    els.sessionFilterChip.hidden = false;
  } else {
    els.sessionFilterText.textContent = '';
    els.sessionFilterChip.hidden = true;
  }

  const kindButtons = els.kindFilterGroup.querySelectorAll('[data-kind-filter]');
  for (const btn of kindButtons) {
    const active = btn.dataset.kindFilter === state.kindFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  if (messages.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = (state.searchQuery || selectedSession || state.kindFilter !== 'all')
      ? '没有匹配当前筛选条件的消息'
      : '暂无同步消息，可在下方输入消息广播或 @定向调度';
    els.timelineList.replaceChildren(empty);
    return;
  }

  const canModelContext = Boolean(state.hostCapabilities?.updateModelContext);
  const canSendMessage = Boolean(state.hostCapabilities?.message);
  const shouldFold = collapseEdits && state.kindFilter !== 'file_edit';

  if (!state.hasSeededAnimatedMsgs && messages.length > 0) {
    state.hasSeededAnimatedMsgs = true;
    const animateTailStart = Math.max(0, messages.length - 5);
    for (let idx = 0; idx < animateTailStart; idx++) {
      state.animatedMsgSeqs.add(messages[idx].seq);
    }
  }

  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (shouldFold && m.kind === 'file_edit') {
      const run = [m];
      let j = i + 1;
      while (j < messages.length && messages[j].kind === 'file_edit') {
        run.push(messages[j]);
        j += 1;
      }
      if (run.length >= 2) {
        frag.appendChild(buildFileEditFoldCard(run, { canModelContext, canSendMessage }));
      } else {
        frag.appendChild(buildMessageCardElement(m, { canModelContext, canSendMessage }));
      }
      i = j;
      continue;
    }
    frag.appendChild(buildMessageCardElement(m, { canModelContext, canSendMessage }));
    i += 1;
  }

  els.timelineList.replaceChildren(frag);
  if (scrollToBottom) {
    els.timelineScroll.scrollTop = els.timelineScroll.scrollHeight;
  } else {
    els.timelineScroll.scrollTop = prevScrollTop;
  }
}

function renderComposerDeliveryHint(effectiveChannel, activeTopic, inTopic) {
  if (!state.hasInitialSnapshot) {
    els.composerDeliveryHint.hidden = true;
    els.composerDeliveryHint.classList.remove('is-ready', 'is-warn');
    els.composerDeliveryHintText.textContent = '';
    els.btnCopyWatchCmd.hidden = true;
    return;
  }

  let text = '';
  let tone = 'is-warn';
  let showCopyCmd = false;
  const rawTarget = (state.composerTarget || '').trim();

  if (rawTarget) {
    const lowerTarget = rawTarget.toLowerCase();
    const target = state.sessions.find(
      (s) => s.conversationId === rawTarget || (s.alias && s.alias.toLowerCase() === lowerTarget)
    );
    if (target) {
      const name = target.alias || target.shortId || target.conversationId;
      if (target.runState === 'cli_ready') {
        text = `✓ ${name}（agy CLI）已托管待命（0 进程 0 Token），发消息将秒级自动拉起执行`;
        tone = 'is-ready';
        showCopyCmd = false;
      } else if (target.runState === 'watching') {
        text = `✓ ${name} 正在值守待命，发消息约 1 秒内自动唤醒`;
        tone = 'is-ready';
        showCopyCmd = false;
      } else if (target.runState === 'running') {
        text = target.runtime === 'cli'
          ? `✓ ${name}（agy CLI）正在执行中，新消息将排队并在当前回合后自动续跑`
          : `✓ ${name} 正在执行中，下一轮思考自动注入`;
        tone = 'is-ready';
        showCopyCmd = false;
      } else if (target.runtime === 'cli') {
        text = `⚠ ${name}（agy CLI）当前未开启自动唤醒，可在左侧会话卡点击「⚪ 未托管」开启`;
        tone = 'is-warn';
        showCopyCmd = false;
      } else {
        text = `⚠ ${name} 当前已空闲，发送后仅排队，不会自动唤醒`;
        tone = 'is-warn';
        showCopyCmd = true;
      }
    } else {
      text = `⚠ 目标 ${rawTarget} 当前不在线或未记录，发送后仅排队`;
      tone = 'is-warn';
      showCopyCmd = true;
    }
  } else {
    const topicMembers = (inTopic && Array.isArray(activeTopic?.memberIds))
      ? new Set(activeTopic.memberIds)
      : null;
    const scopeSessions = state.sessions.filter((s) => {
      if (topicMembers) return topicMembers.has(s.conversationId);
      return Array.isArray(s.channels) && s.channels.includes(effectiveChannel);
    });
    const cliReady = scopeSessions.filter((s) => s.runState === 'cli_ready').length;
    const watching = scopeSessions.filter((s) => s.runState === 'watching').length;
    const running = scopeSessions.filter((s) => s.runState === 'running').length;
    if (running + watching + cliReady > 0) {
      const parts = [];
      if (cliReady > 0) parts.push(`${cliReady} 个 CLI 就绪`);
      if (watching > 0) parts.push(`${watching} 个值守`);
      if (running > 0) parts.push(`${running} 个执行中`);
      text = `✓ 当前范围内有 ${parts.join('、')}会话，消息发出后将自动投递/唤醒`;
      tone = 'is-ready';
      showCopyCmd = false;
    } else if (scopeSessions.length > 0) {
      const allCli = scopeSessions.every((s) => s.runtime === 'cli');
      text = allCli
        ? '⚠ 当前范围内 CLI 会话均未开启自动唤醒，发送后仅排队待读'
        : '⚠ 当前范围内会话均已空闲，发送后仅排队待读';
      tone = 'is-warn';
      showCopyCmd = !allCli;
    } else {
      text = '⚠ 当前频道/话题暂无活跃会话';
      tone = 'is-warn';
      showCopyCmd = false;
    }
  }

  els.composerDeliveryHint.hidden = false;
  els.composerDeliveryHint.classList.toggle('is-ready', tone === 'is-ready');
  els.composerDeliveryHint.classList.toggle('is-warn', tone === 'is-warn');
  els.composerDeliveryHintText.textContent = text;
  els.btnCopyWatchCmd.hidden = !showCopyCmd;
}

function renderComposer() {
  const activeTopic = getSelectedTopic();
  const inTopic = Boolean(state.selectedTopicId);

  if (inTopic) {
    const topicTitle = activeTopic?.title || state.selectedTopicId;
    els.composerTopicLabel.textContent = `当前发送至话题：💬 ${topicTitle}`;
    els.composerTopicBar.hidden = false;
  } else {
    els.composerTopicLabel.textContent = '';
    els.composerTopicBar.hidden = true;
  }

  const chNames = Array.from(new Set([
    ...state.channels.map((c) => c.name),
    state.composerChannel || 'global',
  ].filter(Boolean)));

  const chFrag = document.createDocumentFragment();
  for (const name of chNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = getChannelLabel(name);
    chFrag.appendChild(opt);
  }
  els.composerChannel.replaceChildren(chFrag);
  const effectiveChannel = inTopic && activeTopic
    ? activeTopic.channel
    : (chNames.includes(state.composerChannel) ? state.composerChannel : chNames[0]);
  els.composerChannel.value = effectiveChannel;
  els.composerChannel.disabled = inTopic;

  const targetFrag = document.createDocumentFragment();
  const broadcastOpt = document.createElement('option');
  broadcastOpt.value = '';
  broadcastOpt.textContent = inTopic ? '话题广播（话题成员）' : '频道广播（所有人）';
  targetFrag.appendChild(broadcastOpt);

  const seenTargets = new Set();
  for (const s of state.sessions) {
    const val = s.alias || s.conversationId;
    if (!val || seenTargets.has(val)) continue;
    seenTargets.add(val);
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = `@${s.alias} (${s.shortId})`;
    targetFrag.appendChild(opt);
  }
  if (state.composerTarget && !seenTargets.has(state.composerTarget)) {
    const customOpt = document.createElement('option');
    customOpt.value = state.composerTarget;
    customOpt.textContent = `@${state.composerTarget}`;
    targetFrag.appendChild(customOpt);
  }
  els.composerTarget.replaceChildren(targetFrag);
  els.composerTarget.value = state.composerTarget || '';

  const isUrgent = state.composerPriority === 'urgent';
  els.composerPriority.textContent = isUrgent ? '紧急' : '普通';
  els.composerPriority.classList.toggle('is-urgent', isUrgent);
  els.composerPriority.setAttribute('aria-pressed', String(isUrgent));

  const requireAck = Boolean(state.composerRequireAck);
  els.composerRequireAck.classList.toggle('is-active', requireAck);
  els.composerRequireAck.setAttribute('aria-pressed', String(requireAck));

  const targetClearCh = getClearTargetChannel();
  const targetClearLabel = getChannelLabel(targetClearCh);
  if (inTopic) {
    const topicTitle = activeTopic?.title || state.selectedTopicId;
    if (state.clearConfirmTopicId === state.selectedTopicId) {
      els.composerClear.hidden = true;
      els.clearConfirmBox.hidden = false;
      els.clearConfirmLabel.textContent = `确认清空话题「${topicTitle}」的消息？（保留话题及成员）`;
      els.btnConfirmClear.disabled = state.clearInFlight;
      els.btnCancelClear.disabled = state.clearInFlight;
    } else {
      els.composerClear.hidden = false;
      els.composerClear.textContent = '清空当前话题消息';
      els.composerClear.title = `清空话题「${topicTitle}」的消息（保留话题及成员）`;
      els.clearConfirmBox.hidden = true;
    }
  } else if (state.clearConfirmChannel) {
    const confirmChLabel = getChannelLabel(state.clearConfirmChannel);
    els.composerClear.hidden = true;
    els.clearConfirmBox.hidden = false;
    els.clearConfirmLabel.textContent = `确认清空 ${confirmChLabel} 的消息？（保留会话订阅）`;
    els.btnConfirmClear.disabled = state.clearInFlight;
    els.btnCancelClear.disabled = state.clearInFlight;
  } else {
    els.composerClear.hidden = false;
    els.composerClear.textContent = `清空 ${targetClearLabel} 消息`;
    els.composerClear.title = `清空频道 ${targetClearLabel} 的消息（保留会话订阅）`;
    els.clearConfirmBox.hidden = true;
  }

  els.composerSend.disabled = state.sendingInFlight;
  els.composerSend.textContent = state.sendingInFlight ? '发送中…' : '发送';

  renderComposerDeliveryHint(effectiveChannel, activeTopic, inTopic);
}

function renderAll({ scrollToBottom = false } = {}) {
  renderTopbar();
  renderChannelTabs();
  renderSessions();
  renderOnboardingCard();
  renderChannelContextAndTopics();
  renderTopicThreadHeader();
  renderTimeline({ scrollToBottom });
  renderComposer();
  if (state.cliConsoleSessionId && !els.cliConsoleModal.hidden) {
    renderCliConsoleHeaderAndControls();
  }
}

function getClearTargetChannel() {
  if (state.selectedTopicId) {
    const topic = getSelectedTopic();
    if (topic) return topic.channel;
  }
  if (state.selectedChannel && state.selectedChannel !== '__all__') {
    return state.selectedChannel;
  }
  return state.composerChannel || 'global';
}

function selectChannel(channel) {
  state.selectedChannel = channel;
  state.channelSubView = 'messages';
  state.selectedTopicId = null;
  state.resolveBarOpen = false;
  state.clearConfirmChannel = null;
  state.clearConfirmTopicId = null;
  if (channel === '__all__') {
    state.unreadByChannel.clear();
  } else {
    state.unreadByChannel.set(channel, 0);
    state.composerChannel = channel;
    state.composerChannelTouched = false;
    loadChannelHistory(channel);
  }
  renderAll({ scrollToBottom: true });
  if (state.searchQuery.trim()) {
    scheduleServerSearch({ immediate: true });
  }
}

function setChannelSubView(view) {
  const allowed = ['messages', 'topics', 'tasks', 'locks'];
  let nextView = allowed.includes(view) ? view : 'messages';
  if (state.selectedChannel === '__all__' && nextView === 'topics') {
    nextView = 'messages';
  }
  state.channelSubView = nextView;
  state.onboardingForcedOpen = false;
  state.selectedTopicId = null;
  state.resolveBarOpen = false;
  state.clearConfirmChannel = null;
  state.clearConfirmTopicId = null;
  renderAll({ scrollToBottom: state.channelSubView === 'messages' });
  if ((nextView === 'tasks' || nextView === 'locks') && state.connected) {
    refreshSnapshot({ full: true });
  } else if (nextView === 'messages' && state.searchQuery.trim()) {
    scheduleServerSearch({ immediate: true });
  }
}

function openTopic(topicId) {
  if (!topicId) return;
  const topic = state.topics.find((t) => t.topicId === topicId);
  state.selectedTopicId = topicId;
  state.unreadByTopic.set(topicId, 0);
  state.resolveBarOpen = false;
  state.clearConfirmChannel = null;
  state.clearConfirmTopicId = null;
  if (topic) {
    state.selectedChannel = topic.channel;
    state.unreadByChannel.set(topic.channel, 0);
    state.channelSubView = 'topics';
    state.composerChannel = topic.channel;
    state.composerChannelTouched = false;
  }
  loadTopicHistory(topicId);
  renderAll({ scrollToBottom: true });
}

function exitTopicToTopics() {
  state.selectedTopicId = null;
  state.resolveBarOpen = false;
  state.clearConfirmChannel = null;
  state.clearConfirmTopicId = null;
  if (state.selectedChannel !== '__all__') {
    state.channelSubView = 'topics';
  }
  renderAll();
}

function exitTopicToMessages() {
  state.selectedTopicId = null;
  state.resolveBarOpen = false;
  state.clearConfirmChannel = null;
  state.clearConfirmTopicId = null;
  state.channelSubView = 'messages';
  renderAll({ scrollToBottom: true });
}

async function hydrateSnapshotHistory(queryArgs) {
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: 'app_get_snapshot',
      arguments: queryArgs,
    });
    const list = res?.structuredContent?.messages;
    if (!Array.isArray(list) || list.length === 0) return;
    const indexBySeq = new Map(state.messages.map((m, i) => [m.seq, i]));
    let changed = false;
    for (const msg of list) {
      const existingIdx = indexBySeq.get(msg.seq);
      if (existingIdx !== undefined) {
        state.messages[existingIdx] = msg;
        changed = true;
      } else {
        state.seenSeqs.add(msg.seq);
        state.messages.push(msg);
        changed = true;
      }
    }
    if (changed) {
      state.messages.sort((a, b) => a.seq - b.seq);
      if (state.messages.length > MAX_LOCAL_MESSAGES) {
        state.messages = state.messages.slice(-MAX_LOCAL_MESSAGES);
        state.seenSeqs = new Set(state.messages.map((m) => m.seq));
      }
      renderTimeline({ scrollToBottom: true });
    }
  } catch {
    // Best-effort history hydration
  }
}

function loadTopicHistory(topicId) {
  if (!topicId) return;
  return hydrateSnapshotHistory({ topicId, activeWithinMinutes: 120, limit: 120 });
}

function loadChannelHistory(channel) {
  if (!channel || channel === '__all__') return;
  return hydrateSnapshotHistory({ channel, activeWithinMinutes: 120, limit: 80 });
}

function startRename(session) {
  state.editingSessionId = session.conversationId;
  state.editingAliasDraft = session.alias || '';
  renderSessions();
  const inputs = document.querySelectorAll('[data-rename-input]');
  for (const input of inputs) {
    if (input.dataset.renameInput === session.conversationId) {
      input.focus();
      input.select();
      break;
    }
  }
}

function cancelRename() {
  state.editingSessionId = null;
  state.editingAliasDraft = '';
  renderSessions();
}

async function stopWatchSession(session) {
  const cid = session?.conversationId;
  if (!cid || state.stoppingWatchIds.has(cid)) return;
  state.stoppingWatchIds.add(cid);
  renderSessions();
  try {
    const res = await app.callServerTool({
      name: 'app_stop_watch',
      arguments: { conversationId: cid },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '停止值守失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const label = structured?.session?.alias || session.alias || session.shortId || cid.slice(0, 6);
    showToast(`已向 ${label} 发送停止值守指令`, 'success');
  } catch (err) {
    showToast(`停止值守失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.stoppingWatchIds.delete(cid);
    renderAll();
  }
}

async function submitRename(conversationId) {
  const nextAlias = state.editingAliasDraft.trim().slice(0, 48);
  if (!nextAlias) {
    showToast('会话别名不能为空', 'warning');
    return;
  }
  const prevSession = state.sessions.find((s) => s.conversationId === conversationId);
  state.renamingInFlight = true;
  renderSessions();
  try {
    const res = await app.callServerTool({
      name: 'app_rename_session',
      arguments: { conversationId, alias: nextAlias },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '重命名失败');
    }
    const updated = res?.structuredContent?.session;
    if (updated) {
      state.sessions = state.sessions.map((s) =>
        s.conversationId === conversationId ? { ...s, ...updated } : s
      );
      if (
        state.selectedSessionId === conversationId &&
        prevSession &&
        (state.composerTarget === prevSession.alias || state.composerTarget === conversationId)
      ) {
        state.composerTarget = updated.alias || nextAlias;
      }
    }
    state.editingSessionId = null;
    state.editingAliasDraft = '';
    showToast(`已重命名为“${nextAlias}”`, 'success');
    await refreshSnapshot({ full: true });
  } catch (err) {
    showToast(`改名失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.renamingInFlight = false;
    renderAll();
  }
}

async function copyTextBestEffort(text) {
  if (!text || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function openFileInAuxPane(filePath, workspace) {
  const resolved = resolveFileUri(filePath, workspace);
  if (resolved.error) {
    showToast(resolved.error, 'warning');
    return;
  }
  const displayPath = resolved.path || filePath;
  if (!isAuxSurface()) {
    const copied = await copyTextBestEffort(displayPath);
    const suffix = copied ? '（已复制路径）' : '';
    showToast(`当前为全局总览模式，无法自动打开侧栏文件：${displayPath}${suffix}`, 'warning');
    return;
  }
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: resolved.uri },
      },
      toggleAuxPaneResultSchema
    );
    if (res?.isError) {
      const copied = await copyTextBestEffort(displayPath);
      const suffix = copied ? '（已复制路径）' : '';
      showToast(`当前为全局总览模式，无法自动打开侧栏文件：${displayPath}${suffix}`, 'warning');
    }
  } catch {
    const copied = await copyTextBestEffort(displayPath);
    const suffix = copied ? '（已复制路径）' : '';
    showToast(`无法自动打开侧栏文件：${displayPath}${suffix}`, 'warning');
  }
}

async function attachMessageAsContext(msg, btn) {
  btn.disabled = true;
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: formatMessageForTransfer(msg),
          _meta: {
            'com.google.antigravity/ui': {
              label: `同步消息 #${msg.seq}`,
            },
          },
        },
      ],
    });
    showToast(`已将同步消息 #${msg.seq} 挂为模型上下文`, 'success');
  } catch (err) {
    showToast(`挂载上下文失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    btn.disabled = false;
  }
}

async function pushMessageToConversation(msg, btn) {
  btn.disabled = true;
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: formatMessageForTransfer(msg),
        },
      ],
    });
    if (res?.isError) {
      showToast('当前宿主拒绝推入消息到会话', 'danger');
    } else {
      showToast(`已将同步消息 #${msg.seq} 推入当前会话`, 'success');
    }
  } catch (err) {
    showToast(`推入当前会话失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    btn.disabled = false;
  }
}

function focusReplyTo(alias, channel) {
  if (alias) {
    state.composerTarget = alias;
  }
  if (channel) {
    state.composerChannel = channel;
    state.composerChannelTouched = true;
  }
  renderComposer();
  els.composerInput.focus();
}

async function sendHumanMessage() {
  if (state.sendingInFlight) return;
  const text = els.composerInput.value.trim();
  if (!text) {
    showToast('请输入要发送的消息内容', 'warning');
    els.composerInput.focus();
    return;
  }

  const activeTopic = getSelectedTopic();
  const topicId = state.selectedTopicId || null;
  const channel = (topicId && activeTopic?.channel) ? activeTopic.channel : (state.composerChannel || 'global');
  const to = state.composerTarget ? state.composerTarget.trim() : undefined;
  const priority = state.composerPriority === 'urgent' ? 'urgent' : 'normal';

  state.sendingInFlight = true;
  renderComposer();
  try {
    const args = {
      channel,
      message: text,
      priority,
      kind: 'msg',
      senderAlias: '人工调度',
      requireAck: Boolean(state.composerRequireAck),
    };
    if (to) args.to = to;
    if (topicId) args.topicId = topicId;

    const res = await app.callServerTool({
      name: 'app_post_message',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '发送失败');
    }

    els.composerInput.value = '';
    if (!topicId && state.selectedChannel !== '__all__' && state.selectedChannel !== channel) {
      state.selectedChannel = channel;
      state.channelSubView = 'messages';
      state.unreadByChannel.set(channel, 0);
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: true });
    } else {
      await refreshSnapshot({ full: false, forceScroll: true });
    }
    const seq = structured?.published?.seq;
    const delivery = structured?.published?.delivery;
    if (delivery?.state === 'queued_idle' || delivery?.state === 'no_recipients') {
      showToast(
        delivery?.notInScope
          ? `消息 #${seq ?? '?'} 已入队，但目标未加入当前频道/话题（暂不会自动唤醒）`
          : `消息 #${seq ?? '?'} 已入队，但目标当前已空闲（暂不会自动唤醒）`,
        'warning'
      );
    } else if (delivery?.state === 'pending_wakeup') {
      showToast(`消息 #${seq ?? '?'} 已发送，目标值守/执行会话将自动处理`, 'success');
    } else {
      showToast(
        topicId
          ? `消息已发送至话题「${activeTopic?.title || topicId}」`
          : `消息已发送至 ${getChannelLabel(channel)}`,
        'success'
      );
    }
    spawnParticleBurst(els.composerSend, 'cyan');
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.sendingInFlight = false;
    renderComposer();
  }
}

async function confirmClearChannel() {
  const channel = state.clearConfirmChannel;
  const topicId = state.clearConfirmTopicId;
  if (!channel || state.clearInFlight) return;
  state.clearInFlight = true;
  renderComposer();
  try {
    const args = { channel };
    if (topicId) args.topicId = topicId;
    const res = await app.callServerTool({
      name: 'app_clear_channel',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '清空失败');
    }
    const deleted = Number(res?.structuredContent?.cleared?.deletedMessages || 0);
    state.clearConfirmChannel = null;
    state.clearConfirmTopicId = null;
    if (topicId) {
      state.unreadByTopic.delete(topicId);
      const topic = getSelectedTopic();
      showToast(`已清空话题「${topic?.title || topicId}」的 ${deleted} 条消息（保留话题及成员）`, 'success');
    } else {
      state.unreadByChannel.delete(channel);
      showToast(`已清空 ${getChannelLabel(channel)}（删除 ${deleted} 条消息，已保留订阅）`, 'success');
    }
    await refreshSnapshot({ full: true });
  } catch (err) {
    showToast(`清空失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.clearInFlight = false;
    renderComposer();
  }
}

function buildMarkdownExport() {
  const messages = getFilteredMessages();
  if (state.selectedTopicId) {
    const topic = getSelectedTopic();
    const title = topic?.title || state.selectedTopicId;
    const chLabel = getChannelLabel(topic?.channel || state.selectedChannel);
    const stLabel = topicStatusMeta(topic?.status || 'open').label;
    const members = Array.isArray(topic?.memberIds) && topic.memberIds.length > 0
      ? topic.memberIds.map((cid) => `@${getSessionAlias(cid)}`).join('、')
      : '（暂无指定成员）';
    const lines = [
      `# 话题同步记录：${title}`,
      '',
      `- 所属频道：${chLabel}`,
      `- 话题状态：${stLabel}`,
      `- 话题成员：${members}`,
      `- 导出时间：${formatFullDateTime(Date.now())}`,
      `- 消息条数：${messages.length} 条`,
    ];
    if (topic?.resolution) {
      lines.push(`- 解决结论：${topic.resolution}`);
    }
    lines.push('', '## 话题消息', '');
    if (messages.length === 0) {
      lines.push('- （暂无匹配消息）');
    } else {
      for (const m of messages) {
        const toPart = m.toSession ? ` -> @${m.toSession}` : '';
        const flags = [
          kindLabel(m.kind).text,
          m.priority === 'urgent' ? '紧急' : null,
        ].filter(Boolean).join('/');
        lines.push(`- **[#${m.seq} | ${chLabel} | ${formatClock(m.createdAt)}]** ${m.senderAlias}${toPart} (${flags})：${m.body}`);
      }
    }
    return lines.join('\n');
  }

  const scopeLabel = state.selectedChannel === '__all__'
    ? '全部频道'
    : (state.selectedChannel === 'global'
      ? '#global'
      : `${getChannelLabel(state.selectedChannel)} (#${state.selectedChannel})`);
  const sessions = getFilteredSessions();
  const lines = [
    `# 多会话同步记录（${scopeLabel}）`,
    '',
    `- 导出时间：${formatFullDateTime(Date.now())}`,
    `- 活跃会话：${sessions.length} 个`,
    `- 消息条数：${messages.length} 条`,
    '',
    '## 活跃会话',
    '',
  ];
  if (sessions.length === 0) {
    lines.push('- （暂无匹配会话）');
  } else {
    for (const s of sessions) {
      const ws = s.workspace ? ` | 工作区: \`${s.workspace}\`` : '';
      lines.push(`- **${s.alias}** (\`${s.shortId}\`) · ${sessionStateMeta(s).label}${ws}`);
    }
  }
  lines.push('', '## 消息总线', '');
  if (messages.length === 0) {
    lines.push('- （暂无匹配消息）');
  } else {
    for (const m of messages) {
      const toPart = m.toSession ? ` -> @${m.toSession}` : '';
      const topicPart = m.topicId ? ` | 话题: ${m.topicTitle || m.topicId}` : '';
      const flags = [
        kindLabel(m.kind).text,
        m.priority === 'urgent' ? '紧急' : null,
      ].filter(Boolean).join('/');
      lines.push(`- **[#${m.seq} | ${getChannelLabel(m.channel)}${topicPart} | ${formatClock(m.createdAt)}]** ${m.senderAlias}${toPart} (${flags})：${m.body}`);
    }
  }
  return lines.join('\n');
}

function openCopyFallbackModal(title, content) {
  els.markdownModalTitle.textContent = title;
  els.markdownModalText.value = content;
  els.markdownModal.hidden = false;
  els.markdownModalText.focus();
  els.markdownModalText.select();
}

async function copyMarkdown() {
  const md = buildMarkdownExport();
  const copied = await copyTextBestEffort(md);
  if (copied) {
    showToast('已复制 Markdown 到剪贴板', 'success');
    return;
  }
  openCopyFallbackModal('导出 Markdown 内容', md);
}

async function copyWatchCommand() {
  const copied = await copyTextBestEffort(STANDBY_WATCH_PROMPT);
  if (copied) {
    showToast('已复制值守口令到剪贴板，可发送给目标会话开启值守', 'success');
    return;
  }
  openCopyFallbackModal('复制后台值守口令', STANDBY_WATCH_PROMPT);
}

function closeMarkdownModal() {
  els.markdownModal.hidden = true;
}

function renderMemberCheckboxes(container, selectedIdsSet, { channelForTag = null } = {}) {
  if (!state.sessions || state.sessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'modal-member-empty';
    empty.textContent = '暂无活跃会话';
    container.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const s of state.sessions) {
    const item = document.createElement('label');
    item.className = 'modal-member-item';

    const left = document.createElement('span');
    left.className = 'modal-member-left';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.dataset.memberId = s.conversationId;
    chk.dataset.online = s.status === 'online' ? 'true' : 'false';
    chk.checked = selectedIdsSet.has(s.conversationId);

    const aliasSpan = document.createElement('span');
    aliasSpan.className = 'modal-member-alias';
    aliasSpan.textContent = s.alias || s.shortId || s.conversationId.slice(0, 6);
    left.append(chk, aliasSpan);

    const meta = document.createElement('span');
    meta.className = 'modal-member-meta';

    const st = sessionStateMeta(s);
    const stBadge = document.createElement('span');
    stBadge.className = `status-badge ${st.cls}`;
    stBadge.textContent = st.label;
    meta.appendChild(stBadge);

    if (channelForTag && Array.isArray(s.channels) && s.channels.includes(channelForTag)) {
      const chBadge = document.createElement('span');
      chBadge.className = 'badge';
      chBadge.textContent = '在频道中';
      meta.appendChild(chBadge);
    }

    const idSpan = document.createElement('span');
    idSpan.className = 'session-short-id';
    idSpan.textContent = s.shortId || s.conversationId.slice(0, 6);
    meta.appendChild(idSpan);

    item.append(left, meta);
    frag.appendChild(item);
  }
  container.replaceChildren(frag);
}

function getCheckedMemberIds(container) {
  return Array.from(container.querySelectorAll('input[type="checkbox"][data-member-id]'))
    .filter((chk) => chk.checked)
    .map((chk) => chk.dataset.memberId)
    .filter(Boolean);
}

function openChannelModal() {
  els.inputChannelName.value = '';
  els.inputChannelDesc.value = '';
  renderMemberCheckboxes(els.channelModalMembers, new Set());
  els.channelModal.hidden = false;
  els.inputChannelName.focus();
}

function closeChannelModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.channelModal.hidden = true;
}

async function submitChannelModal() {
  if (state.modalSubmitInFlight) return;
  const displayName = els.inputChannelName.value.trim();
  if (!displayName) {
    showToast('请输入群聊名称', 'warning');
    els.inputChannelName.focus();
    return;
  }
  if (displayName.toLowerCase() === 'global' || displayName === '__all__') {
    showToast('该群聊名称为系统保留名称，请换一个名称', 'warning');
    els.inputChannelName.focus();
    return;
  }
  const description = els.inputChannelDesc.value.trim();
  const memberIds = getCheckedMemberIds(els.channelModalMembers);

  state.modalSubmitInFlight = true;
  els.btnSubmitChannel.disabled = true;
  els.btnSubmitChannel.textContent = '创建中…';
  try {
    const res = await app.callServerTool({
      name: 'app_create_channel',
      arguments: {
        displayName,
        description,
        memberIds,
      },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '创建群聊失败');
    }
    const structured = res?.structuredContent;
    const createdChannel = structured?.channel?.channel;
    closeChannelModal(true);
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: true });
    } else {
      await refreshSnapshot({ full: true });
    }
    if (createdChannel) {
      selectChannel(createdChannel);
    }
    showToast(`已创建群聊「${displayName}」`, 'success');
  } catch (err) {
    showToast(`创建群聊失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitChannel.disabled = false;
    els.btnSubmitChannel.textContent = '创建群聊';
  }
}

function buildChannelNamesList() {
  return Array.from(new Set([
    ...state.channels.map((c) => c.name),
    state.selectedChannel !== '__all__' ? state.selectedChannel : '',
    state.composerChannel || 'global',
  ].filter(Boolean)));
}

function populateChannelSelect(selectEl, preferredChannel = '') {
  const chNames = buildChannelNamesList();
  const frag = document.createDocumentFragment();
  for (const name of chNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = getChannelLabel(name);
    frag.appendChild(opt);
  }
  selectEl.replaceChildren(frag);
  const chosen = (preferredChannel && chNames.includes(preferredChannel))
    ? preferredChannel
    : (state.selectedChannel !== '__all__' && chNames.includes(state.selectedChannel)
      ? state.selectedChannel
      : (chNames.includes(state.composerChannel) ? state.composerChannel : (chNames[0] || 'global')));
  selectEl.value = chosen;
  return chosen;
}

function prefillProgressInquiry(session) {
  if (!session) return;
  const alias = session.alias || session.shortId || session.conversationId;
  state.composerTarget = alias;
  const syncChannel = session.defaultChannel || (Array.isArray(session.channels) ? session.channels[0] : '');
  if (syncChannel) {
    state.composerChannel = syncChannel;
    state.composerChannelTouched = true;
  }
  state.composerRequireAck = true;
  els.composerInput.value = `@${alias} 请同步当前进度、已完成项以及是否存在阻塞？`;
  renderComposer();
  els.composerInput.focus();
}

function dispatchTaskToComposer(task) {
  if (!task) return;
  if (task.channel) {
    state.composerChannel = task.channel;
    state.composerChannelTouched = true;
  }
  const assigneeAlias = task.assigneeAlias || (task.assigneeId ? getSessionAlias(task.assigneeId) : '');
  if (assigneeAlias && assigneeAlias !== '人工调度') {
    state.composerTarget = assigneeAlias;
  }
  state.composerRequireAck = true;
  if (task.priority === 'urgent') {
    state.composerPriority = 'urgent';
  }
  const targetPrefix = assigneeAlias ? `@${assigneeAlias} ` : '';
  const descPart = task.description ? `：${task.description}` : '';
  els.composerInput.value = `${targetPrefix}请推进协同任务「${task.title}」(${task.taskId})${descPart}`;
  renderComposer();
  els.composerInput.focus();
  showToast(`已将任务「${task.title}」填入底部调度栏，按发送即可派发`, 'info');
}

function applyQuickChip(chipKey) {
  const tpl = QUICK_CHIP_TEMPLATES[chipKey];
  if (!tpl) return;
  const target = (state.composerTarget || '').trim();
  const prefix = target ? `@${target} ` : '';
  els.composerInput.value = `${prefix}${tpl.text}`;
  if (tpl.requireAck) {
    state.composerRequireAck = true;
  }
  renderComposer();
  els.composerInput.focus();
}

async function sendWatchPromptToCurrent(triggerBtn = null) {
  if (!state.hostCapabilities?.message) {
    openWakeupModal();
    return;
  }
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: STANDBY_WATCH_PROMPT }],
    });
    if (res?.isError) {
      showToast('当前宿主拒绝发送值守指令到会话', 'danger');
    } else {
      showToast('已向当前会话发送值守启动口令', 'success');
    }
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function spawnNewCollaborativeSession(customPrompt = '', triggerBtn = null) {
  if (!state.hostCapabilities?.message) {
    showToast('当前表面不支持拉起新会话（请在侧栏协同模式使用）', 'warning');
    return;
  }
  if (triggerBtn) triggerBtn.disabled = true;
  const targetCh = state.selectedChannel !== '__all__' ? state.selectedChannel : (state.composerChannel || 'global');
  const targetSess = state.wakeupTargetSessionId
    ? state.sessions.find((s) => s.conversationId === state.wakeupTargetSessionId)
    : null;
  const targetHint = targetSess ? `（接力协同 @${targetSess.alias || targetSess.shortId}）` : '';
  const text = customPrompt || `请加入频道 ${targetCh}，${STANDBY_WATCH_PROMPT}${targetHint}。`;
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } },
    });
    if (res?.isError) {
      showToast('宿主拒绝拉起新协同会话', 'danger');
    } else {
      showToast('已拉起新后台协同会话并发送值守指令', 'success');
    }
  } catch (err) {
    showToast(`拉起新会话失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

function openWakeupModal(targetSession = null) {
  const sess = (targetSession && typeof targetSession === 'object' && targetSession.conversationId)
    ? targetSession
    : null;
  state.wakeupTargetSessionId = sess ? sess.conversationId : null;
  if (sess) {
    const meta = sessionStateMeta(sess);
    els.wakeupModalTargetHint.textContent =
      `目标会话：@${sess.alias || sess.shortId} (${sess.shortId || sess.conversationId.slice(0, 6)}) · 当前状态：${meta.label}。可将下方口令发给该会话窗口激活值守：`;
    els.wakeupModalTargetHint.hidden = false;
  } else {
    els.wakeupModalTargetHint.textContent = '';
    els.wakeupModalTargetHint.hidden = true;
  }
  els.wakeupCommandText.value = STANDBY_WATCH_PROMPT;
  const canSendMessage = Boolean(state.hostCapabilities?.message);
  els.wakeupAuxActions.hidden = !canSendMessage;
  els.wakeupModal.hidden = false;
}

function closeWakeupModal() {
  els.wakeupModal.hidden = true;
  state.wakeupTargetSessionId = null;
}

function setSelectedPlaybook(playbookId) {
  const id = PLAYBOOK_LABELS[playbookId] ? playbookId : 'coder_reviewer';
  state.selectedPlaybookId = id;
  for (const card of els.playbookScenarios.querySelectorAll('.playbook-card')) {
    const active = card.dataset.playbookId === id;
    card.classList.toggle('is-selected', active);
    card.setAttribute('aria-pressed', String(active));
  }
}

function openPlaybookModal(preferredPlaybookId = null) {
  const chosenId = (typeof preferredPlaybookId === 'string' && PLAYBOOK_LABELS[preferredPlaybookId])
    ? preferredPlaybookId
    : (state.selectedPlaybookId || 'coder_reviewer');
  setSelectedPlaybook(chosenId);

  const defaultCh = populateChannelSelect(els.selectPlaybookChannel);
  els.inputPlaybookGoal.value = '';

  const preselected = new Set();
  for (const s of state.sessions) {
    const inChannel = Array.isArray(s.channels) && s.channels.includes(defaultCh);
    if (inChannel || s.status === 'online') {
      preselected.add(s.conversationId);
    }
  }
  renderMemberCheckboxes(els.playbookModalMembers, preselected, { channelForTag: defaultCh });

  const canSendMessage = Boolean(state.hostCapabilities?.message);
  els.chkPlaybookSpawnNewWrap.hidden = !canSendMessage;
  els.chkPlaybookSpawnNew.checked = false;

  els.playbookModal.hidden = false;
  els.inputPlaybookGoal.focus();
}

function closePlaybookModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.playbookModal.hidden = true;
}

async function submitPlaybookModal() {
  if (state.modalSubmitInFlight) return;
  const playbookId = state.selectedPlaybookId || 'coder_reviewer';
  const channel = els.selectPlaybookChannel.value || 'global';
  const customGoal = els.inputPlaybookGoal.value.trim();
  const memberIds = getCheckedMemberIds(els.playbookModalMembers);
  const shouldSpawnNew = Boolean(state.hostCapabilities?.message && els.chkPlaybookSpawnNew.checked);

  state.modalSubmitInFlight = true;
  els.btnSubmitPlaybook.disabled = true;
  els.btnSubmitPlaybook.textContent = '启动中…';
  try {
    const res = await app.callServerTool({
      name: 'app_apply_playbook',
      arguments: {
        playbookId,
        channel,
        memberIds,
        customGoal,
      },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '启动协作剧本失败');
    }
    const structured = res?.structuredContent;
    const applied = structured?.applied;
    closePlaybookModal(true);
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: true });
    } else {
      await refreshSnapshot({ full: true });
    }
    if (applied?.topic?.topicId) {
      openTopic(applied.topic.topicId);
    } else if (applied?.channel) {
      selectChannel(applied.channel);
    }
    const label = PLAYBOOK_LABELS[playbookId] || playbookId;
    showToast(`已启动「${label}」协作流：创建话题与 3 项关联任务`, 'success');
    spawnParticleBurst(els.btnOpenPlaybooks, 'violet');

    if (shouldSpawnNew) {
      const topicTitle = applied?.topic?.title || label;
      await spawnNewCollaborativeSession(
        `请加入频道 ${applied?.channel || channel} 的话题「${topicTitle}」(${applied?.topic?.topicId || ''})，读取未读任务并开启后台值守模式（cli.mjs watch）。`
      );
    }
  } catch (err) {
    showToast(`启动协作剧本失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitPlaybook.disabled = false;
    els.btnSubmitPlaybook.textContent = '🚀 一键启动协作流';
  }
}

function renderLockQuickFiles() {
  const seen = new Set();
  const files = [];
  for (const s of state.sessions) {
    for (const fp of (s.lastEditedFiles || [])) {
      if (!fp || seen.has(fp)) continue;
      seen.add(fp);
      files.push(fp);
    }
  }
  if (files.length === 0) {
    els.lockQuickFilesWrap.hidden = true;
    els.lockQuickFiles.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const fp of files.slice(0, 12)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mini-pill';
    btn.textContent = pathBasename(fp) || fp;
    btn.title = fp;
    btn.addEventListener('click', () => {
      const current = els.inputLockPaths.value.trim();
      if (!current) {
        els.inputLockPaths.value = fp;
      } else {
        const parts = current.split(/[\r\n,]+/).map((x) => x.trim()).filter(Boolean);
        if (!parts.includes(fp)) {
          parts.push(fp);
          els.inputLockPaths.value = parts.join(', ');
        }
      }
      els.inputLockPaths.focus();
    });
    frag.appendChild(btn);
  }
  els.lockQuickFiles.replaceChildren(frag);
  els.lockQuickFilesWrap.hidden = false;
}

function openLockModal(opts = {}) {
  const cfg = (opts && typeof opts === 'object' && !(opts instanceof Event)) ? opts : {};
  els.inputLockPaths.value = typeof cfg.path === 'string' ? cfg.path : '';
  state.pendingLockWorkspace = typeof cfg.workspace === 'string' ? cfg.workspace : '';
  els.selectLockMode.value = cfg.mode === 'advisory' ? 'advisory' : 'exclusive';
  els.selectLockTtl.value = String(cfg.ttlSec || 1800);
  els.inputLockReason.value = typeof cfg.reason === 'string' ? cfg.reason : '';
  populateChannelSelect(els.selectLockChannel, cfg.channel || '');
  renderLockQuickFiles();
  els.lockModal.hidden = false;
  els.inputLockPaths.focus();
}

function closeLockModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.lockModal.hidden = true;
  state.pendingLockWorkspace = '';
}

async function submitLockModal() {
  if (state.modalSubmitInFlight) return;
  const rawPaths = els.inputLockPaths.value
    .split(/[\r\n,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (rawPaths.length === 0) {
    showToast('请输入要锁定的文件路径或通配符模式', 'warning');
    els.inputLockPaths.focus();
    return;
  }
  const channel = els.selectLockChannel.value || 'global';
  const mode = els.selectLockMode.value === 'advisory' ? 'advisory' : 'exclusive';
  const ttlSec = Number(els.selectLockTtl.value) || 1800;
  const reason = els.inputLockReason.value.trim();
  const workspace = state.pendingLockWorkspace || '';

  state.modalSubmitInFlight = true;
  els.btnSubmitLock.disabled = true;
  els.btnSubmitLock.textContent = '上锁中…';
  try {
    const args = { paths: rawPaths, channel, mode, ttlSec, reason };
    if (workspace) args.workspace = workspace;
    const res = await app.callServerTool({
      name: 'app_acquire_lock',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '创建人工保护锁失败');
    }
    const structured = res?.structuredContent;
    if (structured && structured.ok === false) {
      const firstConflict = Array.isArray(structured.conflicts) ? structured.conflicts[0] : null;
      const conflictMsg = firstConflict
        ? `与 @${firstConflict.ownerAlias || firstConflict.ownerId} 持有的 ${firstConflict.pathPattern} 冲突`
        : '存在独占锁冲突';
      showToast(`无法上锁：${conflictMsg}`, 'danger');
      if (structured.snapshot) applySnapshot(structured.snapshot);
      return;
    }
    closeLockModal(true);
    state.selectedTopicId = null;
    if (state.selectedChannel !== '__all__' && state.selectedChannel !== channel) {
      state.selectedChannel = channel;
      state.unreadByChannel.set(channel, 0);
    }
    state.channelSubView = 'locks';
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const count = Array.isArray(structured?.acquired) ? structured.acquired.length : rawPaths.length;
    showToast(`已添加人工保护锁（${count} 条规则）`, 'success');
  } catch (err) {
    showToast(`上锁失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitLock.disabled = false;
    els.btnSubmitLock.textContent = '🛡 确认上锁';
  }
}

async function stopCliJob(job) {
  const jobId = job?.jobId;
  if (!jobId || state.stoppingJobIds.has(jobId)) return;
  state.stoppingJobIds.add(jobId);
  renderSessions();
  try {
    const res = await app.callServerTool({
      name: 'app_stop_cli_worker',
      arguments: { jobId },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '取消 CLI 任务失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast(job.status === 'error' ? '已关闭失败任务提示' : `已取消后台 CLI 启动 (${job.alias || jobId})`, 'success');
  } catch (err) {
    showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.stoppingJobIds.delete(jobId);
    renderSessions();
  }
}

async function stopCliWorker(session) {
  const cid = session?.conversationId;
  if (!cid || state.stoppingCliIds.has(cid)) return;
  state.stoppingCliIds.add(cid);
  renderSessions();
  if (state.cliConsoleSessionId === cid && !els.cliConsoleModal.hidden) {
    renderCliConsoleHeaderAndControls();
  }
  try {
    const res = await app.callServerTool({
      name: 'app_stop_cli_worker',
      arguments: { conversationId: cid },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '停止 CLI 执行失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const label = structured?.session?.alias || session.alias || session.shortId || cid.slice(0, 6);
    showToast(`已向 CLI 会话「${label}」发送停止信号`, 'success');
    if (state.cliConsoleSessionId === cid && !els.cliConsoleModal.hidden) {
      await fetchCliConsoleLogs(cid, { scrollToBottom: true });
    }
  } catch (err) {
    showToast(`停止失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.stoppingCliIds.delete(cid);
    renderAll();
  }
}

async function toggleCliAutoWake(session, nextAutoWake) {
  const cid = session?.conversationId;
  if (!cid || state.configuringCliIds.has(cid)) return;
  state.configuringCliIds.add(cid);
  renderSessions();
  try {
    const res = await app.callServerTool({
      name: 'app_configure_cli_session',
      arguments: { conversationId: cid, autoWake: Boolean(nextAutoWake) },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '更新 CLI 托管状态失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const label = structured?.session?.alias || session.alias || session.shortId || cid.slice(0, 6);
    showToast(
      nextAutoWake ? `已开启 @${label} 的自动唤醒（⚡ CLI 就绪）` : `已关闭 @${label} 的自动唤醒托管`,
      'success'
    );
  } catch (err) {
    showToast(`配置失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.configuringCliIds.delete(cid);
    renderAll();
  }
}

function setCliSpawnPreset(presetId) {
  const key = CLI_SQUAD_PRESETS[presetId] ? presetId : 'single';
  state.cliSpawnPreset = key;
  for (const btn of els.cliSpawnPresets.querySelectorAll('.cli-preset-btn[data-cli-preset]')) {
    const active = btn.dataset.cliPreset === key;
    btn.classList.toggle('is-selected', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  const preset = CLI_SQUAD_PRESETS[key];
  if (key === 'single') {
    els.cliSpawnSquadHint.hidden = true;
    els.cliSpawnSquadHint.textContent = '';
    els.cliSpawnAlias.disabled = false;
  } else {
    els.cliSpawnSquadHint.textContent = preset.hint;
    els.cliSpawnSquadHint.hidden = false;
    els.cliSpawnAlias.disabled = true;
  }
}

function renderCliSpawnCwdChips() {
  const seen = new Set();
  const workspaces = [];
  for (const s of state.sessions) {
    const ws = typeof s?.workspace === 'string' ? s.workspace.trim() : '';
    if (!ws || seen.has(ws)) continue;
    seen.add(ws);
    workspaces.push(ws);
  }
  if (workspaces.length === 0) {
    els.cliSpawnCwdChips.hidden = true;
    els.cliSpawnCwdChips.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const ws of workspaces.slice(0, 8)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mini-pill';
    chip.textContent = `📁 ${pathBasename(ws) || ws}`;
    chip.title = ws;
    chip.addEventListener('click', () => {
      els.cliSpawnCwd.value = ws;
      const matched = state.sessions.find((s) => s.workspace === ws && s.defaultChannel);
      if (
        matched?.defaultChannel &&
        Array.from(els.cliSpawnChannel.options).some((o) => o.value === matched.defaultChannel)
      ) {
        els.cliSpawnChannel.value = matched.defaultChannel;
      }
    });
    frag.appendChild(chip);
  }
  els.cliSpawnCwdChips.replaceChildren(frag);
  els.cliSpawnCwdChips.hidden = false;
}

function renderCliEnvStatusAndModels() {
  const prevModel = els.cliSpawnModel.value;
  if (state.cliEnvLoading) {
    els.cliSpawnEnvStatus.className = 'cli-env-status';
    els.cliSpawnEnvStatus.textContent = '正在检测本机 agy CLI 环境与可用模型…';
    els.btnRefreshCliEnv.disabled = true;
    return;
  }
  els.btnRefreshCliEnv.disabled = false;
  const env = state.cliEnv;
  if (!env) {
    els.cliSpawnEnvStatus.className = 'cli-env-status';
    els.cliSpawnEnvStatus.textContent = '点击「刷新模型」检测本机 agy CLI 环境。';
    return;
  }
  const models = Array.isArray(env.models) ? env.models : [];
  if (env.installed) {
    els.cliSpawnEnvStatus.className = 'cli-env-status is-ok';
    els.cliSpawnEnvStatus.textContent =
      `✓ 已检测到本机 agy CLI（${models.length} 个可用模型 · ${Number(env.discoverableCount || 0)} 个历史 CLI 会话）`;
  } else {
    els.cliSpawnEnvStatus.className = 'cli-env-status is-warn';
    els.cliSpawnEnvStatus.textContent =
      '⚠ 未检测到本机 agy CLI 可执行文件（可安装 agy CLI 或配置 SESSION_SYNC_AGY_BIN）';
  }

  const frag = document.createDocumentFragment();
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = '默认模型（跟随 agy CLI 配置）';
  frag.appendChild(defOpt);
  for (const m of models) {
    if (!m?.id) continue;
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    frag.appendChild(opt);
  }
  els.cliSpawnModel.replaceChildren(frag);
  if (prevModel && models.some((m) => m.id === prevModel)) {
    els.cliSpawnModel.value = prevModel;
  }
}

async function loadCliEnvironment({ refresh = false } = {}) {
  if (state.cliEnvLoading) return;
  state.cliEnvLoading = true;
  renderCliEnvStatusAndModels();
  try {
    const res = await app.callServerTool({
      name: 'app_cli_environment',
      arguments: { refresh: Boolean(refresh) },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '检测 agy CLI 环境失败');
    }
    state.cliEnv = res?.structuredContent?.cliEnv || null;
  } catch (err) {
    els.cliSpawnEnvStatus.className = 'cli-env-status is-warn';
    els.cliSpawnEnvStatus.textContent = `环境检测异常：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    state.cliEnvLoading = false;
    renderCliEnvStatusAndModels();
  }
}

function openCliSpawnModal() {
  setCliSpawnPreset('single');
  const defaultCh = populateChannelSelect(els.cliSpawnChannel);
  const channelSess = defaultCh !== 'global'
    ? state.sessions.find((s) => s.workspace && (s.defaultChannel === defaultCh || (Array.isArray(s.channels) && s.channels.includes(defaultCh))))
    : null;
  const fallbackSess = channelSess || state.sessions.find((s) => s.workspace);
  els.cliSpawnCwd.value = fallbackSess?.workspace || '';
  els.cliSpawnAlias.value = '';
  els.cliSpawnPerm.value = 'safe';
  els.cliSpawnPrompt.value = '';
  for (const chip of els.cliSpawnRoleChips.querySelectorAll('.role-preset-chip')) {
    chip.classList.remove('is-selected');
  }
  renderCliSpawnCwdChips();
  els.cliSpawnModal.hidden = false;
  els.cliSpawnAlias.focus();
  if (!state.cliEnv) {
    loadCliEnvironment({ refresh: false });
  } else {
    renderCliEnvStatusAndModels();
  }
}

function closeCliSpawnModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.cliSpawnModal.hidden = true;
}

async function submitCliSpawnModal() {
  if (state.modalSubmitInFlight) return;
  const presetKey = state.cliSpawnPreset || 'single';
  const cwd = els.cliSpawnCwd.value.trim();
  const channel = els.cliSpawnChannel.value || 'global';
  const model = els.cliSpawnModel.value || '';
  const permissionMode = els.cliSpawnPerm.value === 'auto_all' ? 'auto_all' : 'safe';
  const initialPrompt = els.cliSpawnPrompt.value.trim();

  let args;
  if (presetKey === 'single') {
    const alias = els.cliSpawnAlias.value.trim() || 'CLI-Worker';
    args = {
      alias,
      cwd,
      channel,
      model,
      permissionMode,
      initialPrompt,
    };
  } else {
    const squad = CLI_SQUAD_PRESETS[presetKey];
    args = {
      workers: squad.workers.map((w) => ({
        alias: w.alias,
        cwd,
        channel,
        model,
        permissionMode,
        initialPrompt: initialPrompt ? `${w.promptPrefix}${initialPrompt}` : w.defaultPrompt,
      })),
    };
  }

  state.modalSubmitInFlight = true;
  els.btnSubmitCliSpawn.disabled = true;
  els.btnSubmitCliSpawn.textContent = '拉起中…';
  try {
    const res = await app.callServerTool({
      name: 'app_spawn_cli_worker',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '拉起后台 CLI 终端失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const launchedCount = Number(structured?.launchedCount || 0);
    const totalCount = Array.isArray(structured?.jobs) ? structured.jobs.length : 1;
    if (launchedCount === 0) {
      const errText = structured?.jobs?.[0]?.errorText || '后台 CLI 启动失败';
      showToast(`拉起失败：${errText}`, 'danger');
      return;
    }
    closeCliSpawnModal(true);
    if (state.selectedChannel !== '__all__' && state.selectedChannel !== channel) {
      state.selectedChannel = channel;
      state.channelSubView = 'messages';
      renderAll();
    }
    showToast(`已拉起 ${launchedCount}/${totalCount} 个后台 agy CLI 协同终端`, 'success');
    spawnParticleBurst(els.btnOpenCliSpawn, 'violet');
  } catch (err) {
    showToast(`拉起失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitCliSpawn.disabled = false;
    els.btnSubmitCliSpawn.textContent = '🚀 拉起 CLI 终端';
  }
}

async function copyCliTerminalCommand(cmdText, modalTitle = '复制终端命令') {
  if (!cmdText) return;
  const copied = await copyTextBestEffort(cmdText);
  if (copied) {
    showToast(`已复制命令：${cmdText}`, 'success');
  } else {
    openCopyFallbackModal(modalTitle, cmdText);
  }
}

function renderCliImportList() {
  if (state.cliImportLoading) {
    const loading = document.createElement('div');
    loading.className = 'modal-member-empty';
    loading.textContent = '正在扫描本机 ~/.gemini/antigravity-cli 历史会话…';
    els.cliImportList.replaceChildren(loading);
    return;
  }

  const items = Array.isArray(state.cliImportSessions) ? state.cliImportSessions : [];
  if (items.length > 0 && items[0]?.conversationId) {
    els.cliImportResumeExample.textContent = `agy -r ${items[0].conversationId}`;
  } else {
    els.cliImportResumeExample.textContent = 'agy -r <id>';
  }

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'modal-member-empty';
    empty.textContent = '未发现本机 agy CLI 历史会话（可点击「💻 + 新建 CLI」直接创建，或在外部终端运行 agy）';
    els.cliImportList.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'cli-import-item';
    card.dataset.conversationId = item.conversationId;

    const head = document.createElement('div');
    head.className = 'cli-import-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'cli-import-title-wrap';

    const titleEl = document.createElement('span');
    titleEl.className = 'cli-import-title';
    titleEl.textContent = item.title || item.shortId;

    const idEl = document.createElement('span');
    idEl.className = 'session-short-id';
    idEl.textContent = item.shortId || item.conversationId.slice(0, 6);

    const stepsEl = document.createElement('span');
    stepsEl.className = 'cli-import-steps';
    stepsEl.textContent = `${Number(item.stepCount || 0)} 步`;

    titleWrap.append(titleEl, idEl, stepsEl);
    head.appendChild(titleWrap);

    if (item.alreadyImported) {
      const impBadge = document.createElement('span');
      impBadge.className = `status-badge ${item.cliAutoWake ? 'status-cli-ready' : 'status-idle'}`;
      impBadge.textContent = item.cliAutoWake ? '⚡ 已托管' : '已接入';
      head.appendChild(impBadge);
    }
    card.appendChild(head);

    if (item.preview && item.preview !== item.title) {
      const prevEl = document.createElement('div');
      prevEl.className = 'cli-import-preview';
      prevEl.textContent = item.preview;
      card.appendChild(prevEl);
    }

    const meta = document.createElement('div');
    meta.className = 'cli-import-meta';
    const wsSpan = document.createElement('span');
    wsSpan.textContent = item.workspace ? `工作区：${item.workspace}` : '工作区：(未记录)';
    const timeSpan = document.createElement('span');
    timeSpan.textContent = item.lastModifiedTime ? String(item.lastModifiedTime) : '';
    meta.append(wsSpan, timeSpan);
    card.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'cli-import-actions';

    const aliasInput = document.createElement('input');
    aliasInput.type = 'text';
    aliasInput.className = 'cli-import-alias-input';
    aliasInput.maxLength = 48;
    aliasInput.placeholder = '角色别名（可选，如 后端开发）';
    aliasInput.value = item.alias || '';

    const isImporting = state.cliImportingIds.has(item.conversationId);
    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'btn btn-xs btn-primary btn-import-cli-session';
    importBtn.textContent = isImporting
      ? '接入中…'
      : (item.alreadyImported && item.cliAutoWake ? '⚡ 更新接入配置' : '⚡ 接入并开启自动唤醒');
    importBtn.disabled = isImporting;
    importBtn.addEventListener('click', () => {
      importCliSession(item, aliasInput.value.trim());
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-xs btn-ghost btn-copy-cli-resume';
    copyBtn.textContent = `📋 复制 agy -r ${item.shortId || item.conversationId.slice(0, 6)}`;
    copyBtn.title = `agy -r ${item.conversationId}`;
    copyBtn.addEventListener('click', () => {
      copyCliTerminalCommand(`agy -r ${item.conversationId}`, '复制恢复终端命令');
    });

    actions.append(aliasInput, importBtn, copyBtn);
    card.appendChild(actions);
    frag.appendChild(card);
  }

  els.cliImportList.replaceChildren(frag);
}

async function discoverCliSessions() {
  state.cliImportLoading = true;
  els.btnRefreshCliImport.disabled = true;
  renderCliImportList();
  try {
    const res = await app.callServerTool({
      name: 'app_discover_cli_sessions',
      arguments: { limit: 30 },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '扫描本机 CLI 会话失败');
    }
    state.cliImportSessions = Array.isArray(res?.structuredContent?.localSessions)
      ? res.structuredContent.localSessions
      : [];
  } catch (err) {
    state.cliImportSessions = [];
    showToast(`扫描本机 CLI 会话失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.cliImportLoading = false;
    els.btnRefreshCliImport.disabled = false;
    renderCliImportList();
  }
}

function openCliImportModal() {
  populateChannelSelect(els.cliImportChannel);
  els.cliImportModal.hidden = false;
  discoverCliSessions();
}

function closeCliImportModal(force = false) {
  if (state.cliImportingIds.size > 0 && !force) return;
  els.cliImportModal.hidden = true;
}

async function importCliSession(item, customAlias = '') {
  const cid = item?.conversationId;
  if (!cid || state.cliImportingIds.has(cid)) return;
  state.cliImportingIds.add(cid);
  renderCliImportList();
  const channel = els.cliImportChannel.value || 'global';
  const fallbackTitleAlias = (item.title && !item.title.startsWith('cli-')) ? item.title.slice(0, 32) : '';
  const alias = customAlias || item.alias || fallbackTitleAlias;
  try {
    const res = await app.callServerTool({
      name: 'app_import_cli_session',
      arguments: {
        conversationId: cid,
        alias,
        workspace: item.workspace || '',
        channel,
        autoWake: true,
      },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '接入 CLI 会话失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const importedSess = structured?.session;
    state.cliImportSessions = state.cliImportSessions.map((entry) =>
      entry.conversationId === cid
        ? {
            ...entry,
            alreadyImported: true,
            cliAutoWake: true,
            alias: importedSess?.alias || alias || entry.alias,
          }
        : entry
    );
    showToast(`已接管 CLI 会话「${importedSess?.alias || item.shortId}」并开启自动唤醒`, 'success');
    spawnParticleBurst(els.btnOpenCliImport, 'emerald');
  } catch (err) {
    showToast(`接入失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.cliImportingIds.delete(cid);
    renderCliImportList();
  }
}

function getCliConsoleTargetSession() {
  const cid = state.cliConsoleSessionId;
  if (!cid) return null;
  return state.sessions.find((s) => s.conversationId === cid) || state.cliConsoleSession || null;
}

function renderCliConsoleHeaderAndControls() {
  const sess = getCliConsoleTargetSession();
  if (!sess) return;
  const cid = sess.conversationId;
  const shortId = sess.shortId || cid.slice(0, 6);
  const alias = sess.alias || shortId;

  els.cliConsoleTitle.textContent = `📺 CLI 控制台 · ${alias}`;
  els.cliConsoleShortId.textContent = shortId;

  const meta = sessionStateMeta(sess);
  els.cliConsoleStatus.className = `status-badge ${meta.cls}`;
  els.cliConsoleStatus.textContent = meta.label;
  els.cliConsoleStatus.title = meta.title;

  els.cliConsolePerm.value = sess.cliPermissionMode === 'auto_all' ? 'auto_all' : 'safe';
  els.cliConsolePerm.disabled = state.cliConsoleConfiguring;

  const autoWake = Boolean(sess.cliAutoWake);
  els.btnCliConsoleAutowake.classList.toggle('is-active', autoWake);
  els.btnCliConsoleAutowake.classList.toggle('btn-ghost', !autoWake);
  els.btnCliConsoleAutowake.setAttribute('aria-pressed', String(autoWake));
  els.btnCliConsoleAutowake.textContent = autoWake ? '⚡ 自动唤醒：开' : '⚪ 自动唤醒：关';
  els.btnCliConsoleAutowake.disabled = state.cliConsoleConfiguring;

  els.btnCliConsoleCopyCmd.textContent = `📋 复制终端命令 (agy -r ${shortId})`;
  els.btnCliConsoleCopyCmd.title = `agy -r ${cid}`;

  const isRunning = sess.runState === 'running';
  const isStopping = state.stoppingCliIds.has(cid);
  els.btnCliConsoleStop.disabled = !isRunning || isStopping;
  els.btnCliConsoleStop.textContent = isStopping ? '停止中…' : '⏹ 停止执行';

  const chLabel = getChannelLabel(sess.defaultChannel || (Array.isArray(sess.channels) ? sess.channels[0] : '') || 'global');
  const stepPart = sess.cliLastStep ? ` · 最近步骤：${sess.cliLastStep}` : '';
  els.cliConsoleMeta.textContent =
    `工作区：${sess.workspace || '(默认)'} · 频道：${chLabel} · 模型：${sess.cliModel || '默认模型'}${stepPart}`;
}

function renderCliConsoleLog({ scrollToBottom = false } = {}) {
  const events = Array.isArray(state.cliConsoleEvents) ? state.cliConsoleEvents : [];
  const wasNearBottom = scrollToBottom ||
    (els.cliConsoleLog.scrollHeight - els.cliConsoleLog.scrollTop - els.cliConsoleLog.clientHeight < 48);

  if (events.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'modal-member-empty';
    empty.textContent = state.cliConsoleLoading
      ? '正在加载 CLI 执行日志…'
      : '暂无 CLI 执行日志（向下方输入指令或被 @ 唤醒后将实时流式输出工具调用与结果）';
    els.cliConsoleLog.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const ev of events) {
    const entry = document.createElement('div');
    entry.className = `cli-log-entry is-${ev.kind || 'info'}`;

    const line = document.createElement('div');
    line.className = 'cli-log-line';

    const timeEl = document.createElement('span');
    timeEl.className = 'cli-log-time';
    timeEl.textContent = `[${formatClock(ev.createdAt)}]`;

    const kindEl = document.createElement('span');
    kindEl.className = 'cli-log-kind';
    kindEl.textContent = ev.kind || 'info';

    const sumEl = document.createElement('span');
    sumEl.className = 'cli-log-summary';
    sumEl.textContent = ev.summary || '';

    line.append(timeEl, kindEl, sumEl);
    entry.appendChild(line);

    if (ev.detail) {
      const detailEl = document.createElement('div');
      detailEl.className = 'cli-log-detail';
      const detailStr = String(ev.detail);
      detailEl.textContent = detailStr.length > 500 ? `${detailStr.slice(0, 500)}…` : detailStr;
      entry.appendChild(detailEl);
    }

    frag.appendChild(entry);
  }

  els.cliConsoleLog.replaceChildren(frag);
  if (wasNearBottom) {
    els.cliConsoleLog.scrollTop = els.cliConsoleLog.scrollHeight;
  }
}

async function fetchCliConsoleLogs(conversationId, { scrollToBottom = false } = {}) {
  const cid = conversationId || state.cliConsoleSessionId;
  if (!cid) return;
  state.cliConsoleLoading = true;
  try {
    const res = await app.callServerTool({
      name: 'app_get_cli_logs',
      arguments: { conversationId: cid, limit: 80 },
    });
    if (state.cliConsoleSessionId !== cid || els.cliConsoleModal.hidden) return;
    if (res?.isError) {
      throw new Error(extractResultText(res) || '读取 CLI 日志失败');
    }
    const structured = res?.structuredContent;
    state.cliConsoleEvents = Array.isArray(structured?.events) ? structured.events : [];
    if (structured?.session) {
      const mergedSess = {
        ...(state.cliConsoleSession || {}),
        ...structured.session,
        shortId: state.cliConsoleSession?.shortId || structured.session.conversationId.slice(0, 6),
      };
      state.cliConsoleSession = mergedSess;
      let sessionChanged = false;
      state.sessions = state.sessions.map((s) => {
        if (s.conversationId !== cid) return s;
        if (
          s.runState !== mergedSess.runState ||
          s.cliAutoWake !== mergedSess.cliAutoWake ||
          s.cliPermissionMode !== mergedSess.cliPermissionMode ||
          s.cliLastStep !== mergedSess.cliLastStep
        ) {
          sessionChanged = true;
        }
        return { ...s, ...mergedSess };
      });
      if (sessionChanged) {
        renderSessions();
      }
    }
    state.cliConsoleLoading = false;
    renderCliConsoleHeaderAndControls();
    renderCliConsoleLog({ scrollToBottom });
  } catch (err) {
    state.cliConsoleLoading = false;
    if (state.cliConsoleEvents.length === 0) {
      const errEl = document.createElement('div');
      errEl.className = 'modal-member-empty';
      errEl.textContent = `加载日志失败：${err instanceof Error ? err.message : String(err)}`;
      els.cliConsoleLog.replaceChildren(errEl);
    }
  }
}

function openCliConsoleModal(session) {
  if (!session?.conversationId) return;
  if (state.cliConsoleTimer) {
    clearInterval(state.cliConsoleTimer);
    state.cliConsoleTimer = null;
  }
  state.cliConsoleSessionId = session.conversationId;
  state.cliConsoleSession = session;
  state.cliConsoleEvents = [];
  state.cliConsoleLoading = true;

  els.cliConsoleInput.value = '';
  renderCliConsoleHeaderAndControls();
  renderCliConsoleLog({ scrollToBottom: true });
  els.cliConsoleModal.hidden = false;
  els.cliConsoleInput.focus();

  state.cliConsoleTimer = setInterval(() => {
    if (els.cliConsoleModal.hidden || !state.cliConsoleSessionId) return;
    fetchCliConsoleLogs(state.cliConsoleSessionId);
  }, POLL_INTERVAL_MS);

  fetchCliConsoleLogs(session.conversationId, { scrollToBottom: true });
}

function closeCliConsoleModal() {
  if (state.cliConsoleTimer) {
    clearInterval(state.cliConsoleTimer);
    state.cliConsoleTimer = null;
  }
  state.cliConsoleSessionId = null;
  state.cliConsoleSession = null;
  state.cliConsoleEvents = [];
  els.cliConsoleModal.hidden = true;
}

async function configureCliConsoleSession(patch = {}) {
  const cid = state.cliConsoleSessionId;
  if (!cid || state.cliConsoleConfiguring) return;
  state.cliConsoleConfiguring = true;
  renderCliConsoleHeaderAndControls();
  try {
    const res = await app.callServerTool({
      name: 'app_configure_cli_session',
      arguments: { conversationId: cid, ...patch },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '更新 CLI 配置失败');
    }
    const structured = res?.structuredContent;
    if (structured?.session) {
      const mergedSess = {
        ...(state.cliConsoleSession || {}),
        ...structured.session,
        shortId: state.cliConsoleSession?.shortId || structured.session.conversationId.slice(0, 6),
      };
      state.cliConsoleSession = mergedSess;
      let sessionChanged = false;
      state.sessions = state.sessions.map((s) => {
        if (s.conversationId !== cid) return s;
        if (
          s.runState !== mergedSess.runState ||
          s.cliAutoWake !== mergedSess.cliAutoWake ||
          s.cliPermissionMode !== mergedSess.cliPermissionMode ||
          s.cliLastStep !== mergedSess.cliLastStep
        ) {
          sessionChanged = true;
        }
        return { ...s, ...mergedSess };
      });
      if (sessionChanged) {
        renderSessions();
      }
    }
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast('已更新 CLI 控制台配置', 'success');
  } catch (err) {
    showToast(`配置更新失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.cliConsoleConfiguring = false;
    renderCliConsoleHeaderAndControls();
  }
}

async function sendCliConsoleInstruction() {
  const sess = getCliConsoleTargetSession();
  const cid = sess?.conversationId || state.cliConsoleSessionId;
  if (!cid || state.cliConsoleSending) return;
  const text = els.cliConsoleInput.value.trim();
  if (!text) {
    showToast('请输入要发送给该 CLI 会话的指令', 'warning');
    els.cliConsoleInput.focus();
    return;
  }
  const channel = sess?.defaultChannel || (Array.isArray(sess?.channels) ? sess.channels[0] : '') || state.composerChannel || 'global';

  state.cliConsoleSending = true;
  els.btnCliConsoleSend.disabled = true;
  els.btnCliConsoleSend.textContent = '发送中…';
  try {
    const res = await app.callServerTool({
      name: 'app_post_message',
      arguments: {
        channel,
        message: text,
        to: cid,
        priority: 'urgent',
        kind: 'msg',
        senderAlias: '人工调度',
      },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '发送指令失败');
    }
    els.cliConsoleInput.value = '';
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: true });
    } else {
      await refreshSnapshot({ full: false });
    }
    showToast(`已向 @${sess?.alias || cid.slice(0, 6)} 发送紧急指令，CLI 将自动唤醒执行`, 'success');
    spawnParticleBurst(els.btnCliConsoleSend, 'cyan');
    await fetchCliConsoleLogs(cid, { scrollToBottom: true });
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.cliConsoleSending = false;
    els.btnCliConsoleSend.disabled = false;
    els.btnCliConsoleSend.textContent = '发送';
  }
}

function summarizeMessageTitle(body, maxLen = 72) {
  const firstLine = String(body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  return firstLine.length > maxLen ? `${firstLine.slice(0, maxLen - 1)}…` : firstLine;
}

function openTaskModalFromMessage(msg) {
  if (!msg) return;
  const senderSession = state.sessions.find((s) => s.conversationId === msg.senderId);
  openTaskModal({
    channel: msg.channel || '',
    title: summarizeMessageTitle(msg.body, 72) || `处理消息 #${msg.seq}`,
    description: `${msg.body || ''}\n\n（来源：消息 #${msg.seq} · @${msg.senderAlias || msg.senderId}）`.trim(),
    priority: msg.priority === 'urgent' ? 'urgent' : 'normal',
    assigneeId: senderSession ? senderSession.conversationId : '',
  });
}

function openTopicModalFromMessage(msg) {
  if (!msg) return;
  const memberIds = [];
  if (msg.senderId && msg.senderId !== 'human-ui' && state.sessions.some((s) => s.conversationId === msg.senderId)) {
    memberIds.push(msg.senderId);
  }
  if (msg.toSession) {
    const targetSess = state.sessions.find(
      (s) => s.conversationId === msg.toSession || (s.alias && s.alias.toLowerCase() === msg.toSession.toLowerCase())
    );
    if (targetSess && !memberIds.includes(targetSess.conversationId)) {
      memberIds.push(targetSess.conversationId);
    }
  }
  openTopicModal({
    channel: msg.channel || '',
    title: summarizeMessageTitle(msg.body, 60) || `讨论消息 #${msg.seq}`,
    initialMessage: msg.body || '',
    memberIds,
  });
}

function openTopicModal(prefill = null) {
  const cfg = (prefill && typeof prefill === 'object' && !(prefill instanceof Event)) ? prefill : {};
  const defaultCh = populateChannelSelect(els.selectTopicChannel, cfg.channel || '');

  els.inputTopicTitle.value = typeof cfg.title === 'string' ? cfg.title : '';
  els.inputTopicInitial.value = typeof cfg.initialMessage === 'string' ? cfg.initialMessage : '';
  const initialMembers = new Set(Array.isArray(cfg.memberIds) ? cfg.memberIds : []);
  renderMemberCheckboxes(els.topicModalMembers, initialMembers, { channelForTag: defaultCh });
  els.topicModal.hidden = false;
  els.inputTopicTitle.focus();
}

function closeTopicModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.topicModal.hidden = true;
}

async function submitTopicModal() {
  if (state.modalSubmitInFlight) return;
  const title = els.inputTopicTitle.value.trim();
  if (!title) {
    showToast('请输入话题标题', 'warning');
    els.inputTopicTitle.focus();
    return;
  }
  const channel = els.selectTopicChannel.value || 'global';
  const initialMessage = els.inputTopicInitial.value.trim();
  const memberIds = getCheckedMemberIds(els.topicModalMembers);

  state.modalSubmitInFlight = true;
  els.btnSubmitTopic.disabled = true;
  els.btnSubmitTopic.textContent = '创建中…';
  try {
    const args = {
      channel,
      title,
      memberIds,
    };
    if (initialMessage) {
      args.initialMessage = initialMessage;
    }
    const res = await app.callServerTool({
      name: 'app_create_topic',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '发起话题失败');
    }
    const structured = res?.structuredContent;
    const createdTopicId = structured?.topic?.topicId;
    closeTopicModal(true);
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: true });
    } else {
      await refreshSnapshot({ full: true });
    }
    if (createdTopicId) {
      openTopic(createdTopicId);
    }
    showToast(`已发起话题「${title}」`, 'success');
  } catch (err) {
    showToast(`发起话题失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitTopic.disabled = false;
    els.btnSubmitTopic.textContent = '发起话题';
  }
}

function openTaskModal(prefill = null) {
  const cfg = (prefill && typeof prefill === 'object' && !(prefill instanceof Event)) ? prefill : {};
  populateChannelSelect(els.selectTaskChannel, cfg.channel || '');

  const assigneeFrag = document.createDocumentFragment();
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '待认领（不指定）';
  assigneeFrag.appendChild(noneOpt);
  for (const s of state.sessions) {
    const opt = document.createElement('option');
    opt.value = s.conversationId;
    opt.textContent = `@${s.alias || s.shortId} (${s.shortId || s.conversationId.slice(0, 6)})`;
    assigneeFrag.appendChild(opt);
  }
  els.selectTaskAssignee.replaceChildren(assigneeFrag);
  els.selectTaskAssignee.value = typeof cfg.assigneeId === 'string' ? cfg.assigneeId : '';

  els.inputTaskTitle.value = typeof cfg.title === 'string' ? cfg.title : '';
  els.inputTaskDesc.value = typeof cfg.description === 'string' ? cfg.description : '';
  els.selectTaskPriority.value = cfg.priority === 'urgent' ? 'urgent' : 'normal';
  els.taskModal.hidden = false;
  els.inputTaskTitle.focus();
}

function closeTaskModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.taskModal.hidden = true;
}

async function submitTaskModal() {
  if (state.modalSubmitInFlight) return;
  const title = els.inputTaskTitle.value.trim();
  if (!title) {
    showToast('请输入任务标题', 'warning');
    els.inputTaskTitle.focus();
    return;
  }
  const channel = els.selectTaskChannel.value || 'global';
  const description = els.inputTaskDesc.value.trim();
  const priority = els.selectTaskPriority.value === 'urgent' ? 'urgent' : 'normal';
  const assigneeId = els.selectTaskAssignee.value || '';

  state.modalSubmitInFlight = true;
  els.btnSubmitTask.disabled = true;
  els.btnSubmitTask.textContent = '创建中…';
  try {
    const args = {
      channel,
      title,
      description,
      priority,
    };
    if (assigneeId) args.assigneeId = assigneeId;
    const res = await app.callServerTool({
      name: 'app_create_task',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '创建任务失败');
    }
    const structured = res?.structuredContent;
    closeTaskModal(true);
    state.selectedTopicId = null;
    if (state.selectedChannel !== '__all__' && state.selectedChannel !== channel) {
      state.selectedChannel = channel;
      state.unreadByChannel.set(channel, 0);
    }
    state.channelSubView = 'tasks';
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast(`已创建任务「${title}」`, 'success');
  } catch (err) {
    showToast(`创建任务失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitTask.disabled = false;
    els.btnSubmitTask.textContent = '创建任务';
  }
}

async function updateTaskStatusFromUi(taskId, status) {
  if (!taskId || state.updatingTaskIds.has(taskId)) return;
  state.updatingTaskIds.add(taskId);
  renderChannelContextAndTopics();
  try {
    const res = await app.callServerTool({
      name: 'app_update_task',
      arguments: { taskId, status },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '更新任务状态失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    const statusLabel = TASK_COLUMNS.find((c) => c.status === status)?.label || status;
    showToast(`任务状态已更新为「${statusLabel}」`, 'success');
    if (status === 'done') {
      spawnParticleBurst(els.timelineScroll, 'emerald');
    }
  } catch (err) {
    showToast(`更新任务失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.updatingTaskIds.delete(taskId);
    renderAll();
  }
}

async function deleteTaskFromUi(taskId) {
  if (!taskId || state.deletingTaskIds.has(taskId)) return;
  state.deletingTaskIds.add(taskId);
  renderChannelContextAndTopics();
  try {
    const res = await app.callServerTool({
      name: 'app_delete_task',
      arguments: { taskId },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '删除任务失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast('已删除任务', 'success');
  } catch (err) {
    showToast(`删除任务失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.deletingTaskIds.delete(taskId);
    renderAll();
  }
}

async function releaseLockFromUi(lockId) {
  if (!lockId || state.releasingLockIds.has(lockId)) return;
  state.releasingLockIds.add(lockId);
  renderChannelContextAndTopics();
  try {
    const res = await app.callServerTool({
      name: 'app_release_lock',
      arguments: { lockId, force: true },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '强制解锁失败');
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast('已强制释放文件锁', 'success');
  } catch (err) {
    showToast(`强制解锁失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.releasingLockIds.delete(lockId);
    renderAll();
  }
}

async function ackMessageFromUi(seq, status) {
  if (!seq || state.ackingSeqs.has(seq)) return;
  state.ackingSeqs.add(seq);
  renderTimeline();
  try {
    const res = await app.callServerTool({
      name: 'app_ack_message',
      arguments: { seq, status },
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '回执操作失败');
    }
    const structured = res?.structuredContent;
    if (Array.isArray(structured?.acks) && state.searchResult?.messages) {
      state.searchResult.messages = state.searchResult.messages.map((m) =>
        m.seq === seq ? { ...m, acks: structured.acks } : m
      );
    }
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast(status === 'done' ? `已标记消息 #${seq} 完成` : `已确认消息 #${seq}`, 'success');
    const ackTargetEl = els.timelineList?.querySelector(`.msg-card[data-seq="${seq}"]`) || els.timelineScroll;
    spawnParticleBurst(ackTargetEl, 'emerald');
  } catch (err) {
    showToast(`回执失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.ackingSeqs.delete(seq);
    renderTimeline();
  }
}

async function executeServerSearch(query) {
  const trimmed = String(query || '').trim();
  if (!trimmed || !state.connected) return;
  const epoch = ++state.searchEpoch;
  try {
    const res = await app.callServerTool({
      name: 'app_search',
      arguments: {
        query: trimmed,
        channel: state.selectedChannel === '__all__' ? null : state.selectedChannel,
        topicId: state.selectedTopicId || null,
        limit: 80,
      },
    });
    if (epoch !== state.searchEpoch) return;
    if (state.searchQuery.trim() !== trimmed) return;
    if (res?.isError) {
      throw new Error(extractResultText(res) || '全库检索失败');
    }
    const sc = res?.structuredContent || {};
    state.searchResult = {
      query: trimmed,
      mode: sc.mode || (trimmed.length >= 3 ? 'fts5' : 'like'),
      total: Number(sc.total ?? (Array.isArray(sc.messages) ? sc.messages.length : 0)),
      messages: Array.isArray(sc.messages) ? sc.messages : [],
    };
    renderTimeline();
  } catch (err) {
    if (epoch === state.searchEpoch) {
      showToast(`全库检索异常：${err instanceof Error ? err.message : String(err)}`, 'warning');
    }
  }
}

function scheduleServerSearch({ immediate = false } = {}) {
  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  const trimmed = state.searchQuery.trim();
  if (!trimmed) {
    state.searchEpoch += 1;
    state.searchResult = null;
    renderAll();
    return;
  }
  if (immediate) {
    executeServerSearch(trimmed);
    return;
  }
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    executeServerSearch(state.searchQuery.trim());
  }, SEARCH_DEBOUNCE_MS);
}

function clearSearch({ focus = false, refresh = true } = {}) {
  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  state.searchEpoch += 1;
  state.searchQuery = '';
  state.searchResult = null;
  els.searchInput.value = '';
  renderAll();
  if (focus) {
    els.searchInput.focus();
  }
  if (refresh && state.connected) {
    refreshSnapshot({ full: true });
  }
}

function openMembersModal(context) {
  state.membersModalContext = context;
  let selectedSet = new Set();
  let channelForTag = null;
  if (context.mode === 'channel') {
    els.membersModalTitle.textContent = `管理频道成员：${getChannelLabel(context.channel)}`;
    els.membersModalHint.textContent = '勾选加入该频道的会话。移除成员会同步清理其在该频道内的话题成员资格。';
    selectedSet = new Set(getChannelMemberIds(context.channel));
    channelForTag = context.channel;
  } else {
    const topic = state.topics.find((t) => t.topicId === context.topicId);
    els.membersModalTitle.textContent = `管理话题成员：${topic?.title || context.topicId}`;
    els.membersModalHint.textContent = '仅被勾选的成员会在 [SessionSync] 中收到该话题推送；新成员加入后将收到完整讨论历史。';
    selectedSet = new Set(Array.isArray(topic?.memberIds) ? topic.memberIds : []);
    channelForTag = topic?.channel || null;
  }
  renderMemberCheckboxes(els.membersModalList, selectedSet, { channelForTag });
  els.membersModal.hidden = false;
}

function closeMembersModal(force = false) {
  if (state.modalSubmitInFlight && !force) return;
  els.membersModal.hidden = true;
  state.membersModalContext = null;
}

async function submitMembersModal() {
  const ctx = state.membersModalContext;
  if (!ctx || state.modalSubmitInFlight) return;
  const memberIds = getCheckedMemberIds(els.membersModalList);

  state.modalSubmitInFlight = true;
  els.btnSubmitMembers.disabled = true;
  els.btnSubmitMembers.textContent = '保存中…';
  try {
    const res = ctx.mode === 'channel'
      ? await app.callServerTool({
          name: 'app_set_channel_members',
          arguments: { channel: ctx.channel, memberIds },
        })
      : await app.callServerTool({
          name: 'app_set_topic_members',
          arguments: { topicId: ctx.topicId, memberIds },
        });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '更新成员失败');
    }
    const structured = res?.structuredContent;
    closeMembersModal(true);
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot);
    } else {
      await refreshSnapshot({ full: true });
    }
    showToast('已更新成员列表', 'success');
  } catch (err) {
    showToast(`更新成员失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.modalSubmitInFlight = false;
    els.btnSubmitMembers.disabled = false;
    els.btnSubmitMembers.textContent = '保存成员';
  }
}

async function updateTopicStatus({ status, resolution, announceToChannel }) {
  const topicId = state.selectedTopicId;
  if (!topicId || state.topicActionInFlight) return;
  state.topicActionInFlight = true;
  renderTopicThreadHeader();
  try {
    const args = { topicId, status };
    if (typeof resolution === 'string') args.resolution = resolution;
    if (typeof announceToChannel === 'boolean') args.announceToChannel = announceToChannel;

    const res = await app.callServerTool({
      name: 'app_update_topic',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(extractResultText(res) || '更新话题状态失败');
    }
    if (status === 'resolved') {
      state.resolveBarOpen = false;
      els.inputTopicResolution.value = '';
      els.chkAnnounceChannel.checked = true;
    }
    const structured = res?.structuredContent;
    if (structured?.snapshot) {
      applySnapshot(structured.snapshot, { forceScroll: status === 'resolved' });
    } else {
      await refreshSnapshot({ full: true });
    }
    const toastText = status === 'resolved'
      ? '话题已标记为已解决'
      : (status === 'archived' ? '话题已归档' : '话题已重新打开');
    showToast(toastText, 'success');
  } catch (err) {
    showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'danger');
  } finally {
    state.topicActionInFlight = false;
    renderAll();
  }
}

async function refreshSnapshot({ full = false, forceScroll = false, manual = false } = {}) {
  if (!state.connected) return;
  if (state.polling) {
    if (full || manual) {
      const prev = state.pendingRefresh || { full: false, forceScroll: false, manual: false };
      state.pendingRefresh = {
        full: Boolean(prev.full || full),
        forceScroll: Boolean(prev.forceScroll || forceScroll),
        manual: Boolean(prev.manual || manual),
      };
      if (manual) {
        renderTopbar();
      }
    }
    return;
  }

  state.polling = true;
  if (manual) {
    state.manualRefreshInFlight = true;
    renderTopbar();
  }
  const epoch = ++state.snapshotEpoch;
  try {
    const args = {
      activeWithinMinutes: 120,
      limit: 80,
    };
    if (!full && state.latestSeq > 0) {
      args.sinceSeq = state.latestSeq;
    }
    const res = await app.callServerTool({
      name: 'app_get_snapshot',
      arguments: args,
    });
    if (epoch !== state.snapshotEpoch) return;
    if (res?.isError) {
      throw new Error(extractResultText(res) || '同步快照失败');
    }
    if (res?.structuredContent) {
      const shouldFullSyncReset = !full && res.structuredContent.latestSeq < state.latestSeq;
      applySnapshot(res.structuredContent, {
        resetUnread: full && !state.hasInitialSnapshot,
        forceScroll,
      });
      if (shouldFullSyncReset) {
        const prev = state.pendingRefresh || { full: false, forceScroll: false, manual: false };
        state.pendingRefresh = {
          full: true,
          forceScroll: Boolean(prev.forceScroll || forceScroll),
          manual: Boolean(prev.manual || manual),
        };
      }
    }
    if (manual) {
      showToast('已同步最新数据', 'success');
    }
  } catch (err) {
    setBanner(`同步异常：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.polling = false;
    if (manual) {
      state.manualRefreshInFlight = false;
    }
    const queued = state.pendingRefresh;
    state.pendingRefresh = null;
    if (queued && state.connected) {
      await refreshSnapshot(queued);
    } else {
      renderTopbar();
    }
  }
}

function wireEvents() {
  if (els.btnToggleFx) {
    els.btnToggleFx.addEventListener('click', () => {
      const next = !isFxEnabled();
      setUiPref('fxEnabled', next);
      if (next) {
        requestAnimationFrame(() => spawnParticleBurst(els.btnToggleFx, 'cyan'));
      }
    });
  }

  els.btnAutoRefresh.addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    renderTopbar();
    if (state.autoRefresh) {
      refreshSnapshot({ full: false });
    }
  });

  els.btnRefresh.addEventListener('click', () => {
    state.pollTick = 0;
    refreshSnapshot({ full: true, manual: true });
  });

  els.btnOpenCliSpawn.addEventListener('click', () => {
    openCliSpawnModal();
  });

  els.btnOpenCliImport.addEventListener('click', () => {
    openCliImportModal();
  });

  els.btnPanelSpawnCli.addEventListener('click', () => {
    openCliSpawnModal();
  });

  els.btnOpenPlaybooks.addEventListener('click', () => {
    openPlaybookModal();
  });

  els.btnOpenGuide.addEventListener('click', () => {
    if (!isOnboardingVisible()) {
      state.onboardingForcedOpen = true;
      renderOnboardingCard();
      els.onboardingCard.scrollIntoView({ block: 'nearest' });
    } else if (state.uiPrefs?.onboardingDismissed) {
      state.onboardingForcedOpen = false;
      renderOnboardingCard();
    } else {
      els.onboardingCard.scrollIntoView({ block: 'nearest' });
    }
  });

  els.btnDismissOnboarding.addEventListener('click', () => {
    setUiPref('onboardingDismissed', true);
    showToast('已收起向导（点击右上角「🧭 怎么用」可随时重开）', 'info');
  });

  els.btnOnboardingSpawnCli.addEventListener('click', () => {
    openCliSpawnModal();
  });

  els.btnOnboardingPlaybook.addEventListener('click', () => {
    openPlaybookModal();
  });

  els.btnOnboardingImportCli.addEventListener('click', () => {
    openCliImportModal();
  });

  els.btnToggleCheatsheet.addEventListener('click', () => {
    state.cheatsheetExpanded = !state.cheatsheetExpanded;
    renderOnboardingCard();
  });

  els.onboardingCheatsheetBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('.cheat-cmd-btn[data-cheat-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.cheatCmd || '';
    if (!cmd) return;
    const copied = await copyTextBestEffort(cmd);
    if (copied) {
      showToast('已复制对话口令，可直接粘贴发送给目标会话', 'success');
    } else {
      openCopyFallbackModal('复制常用对话口令', cmd);
    }
  });

  els.channelTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.channel-tab');
    if (!tab || !tab.dataset.channel) return;
    selectChannel(tab.dataset.channel);
  });

  els.btnNewChannel.addEventListener('click', openChannelModal);

  els.tabViewMessages.addEventListener('click', () => {
    setChannelSubView('messages');
  });

  els.tabViewTopics.addEventListener('click', () => {
    setChannelSubView('topics');
  });

  els.tabViewTasks.addEventListener('click', () => {
    setChannelSubView('tasks');
  });

  els.tabViewLocks.addEventListener('click', () => {
    setChannelSubView('locks');
  });

  els.btnManageChannelMembers.addEventListener('click', () => {
    if (state.selectedChannel === '__all__') return;
    openMembersModal({ mode: 'channel', channel: state.selectedChannel });
  });

  els.btnNewTopic.addEventListener('click', () => openTopicModal());
  els.btnNewTask.addEventListener('click', () => openTaskModal());
  els.btnNewLock.addEventListener('click', () => openLockModal());
  els.tasksEmptyBanner.addEventListener('click', (e) => {
    if (e.target.closest('.btn-empty-new-task')) {
      openTaskModal();
    } else if (e.target.closest('.btn-empty-playbook')) {
      openPlaybookModal();
    }
  });

  els.taskStatusFilterGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-task-status-filter]');
    if (!btn || !btn.dataset.taskStatusFilter) return;
    state.taskStatusFilter = btn.dataset.taskStatusFilter;
    renderChannelContextAndTopics();
    renderTimeline();
  });

  els.topicStatusFilterGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-topic-status-filter]');
    if (!btn || !btn.dataset.topicStatusFilter) return;
    state.topicStatusFilter = btn.dataset.topicStatusFilter;
    renderChannelContextAndTopics();
    renderTimeline();
  });

  els.btnBackToTopics.addEventListener('click', exitTopicToTopics);
  els.btnExitTopicComposer.addEventListener('click', exitTopicToMessages);

  els.btnManageTopicMembers.addEventListener('click', () => {
    if (!state.selectedTopicId) return;
    openMembersModal({ mode: 'topic', topicId: state.selectedTopicId });
  });

  els.btnResolveTopic.addEventListener('click', () => {
    state.resolveBarOpen = !state.resolveBarOpen;
    if (state.resolveBarOpen) {
      els.chkAnnounceChannel.checked = true;
    }
    renderTopicThreadHeader();
    if (state.resolveBarOpen) {
      els.inputTopicResolution.focus();
    }
  });

  els.btnCancelResolve.addEventListener('click', () => {
    state.resolveBarOpen = false;
    els.inputTopicResolution.value = '';
    els.chkAnnounceChannel.checked = true;
    renderTopicThreadHeader();
  });

  els.btnConfirmResolve.addEventListener('click', () => {
    updateTopicStatus({
      status: 'resolved',
      resolution: els.inputTopicResolution.value.trim(),
      announceToChannel: els.chkAnnounceChannel.checked,
    });
  });

  els.inputTopicResolution.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      updateTopicStatus({
        status: 'resolved',
        resolution: els.inputTopicResolution.value.trim(),
        announceToChannel: els.chkAnnounceChannel.checked,
      });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      state.resolveBarOpen = false;
      renderTopicThreadHeader();
    }
  });

  els.btnReopenTopic.addEventListener('click', () => {
    updateTopicStatus({ status: 'open' });
  });

  els.btnArchiveTopic.addEventListener('click', () => {
    updateTopicStatus({ status: 'archived' });
  });

  els.searchInput.addEventListener('input', (e) => {
    const nextVal = e.target.value || '';
    const wasActive = Boolean(state.searchQuery.trim());
    state.searchQuery = nextVal;
    if (!nextVal.trim()) {
      clearSearch({ focus: false, refresh: wasActive });
      return;
    }
    if (state.searchResult && state.searchResult.query !== nextVal.trim()) {
      state.searchResult = null;
    }
    renderAll();
    scheduleServerSearch({ immediate: false });
  });

  els.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      scheduleServerSearch({ immediate: true });
    } else if (e.key === 'Escape') {
      if (state.searchQuery || els.searchInput.value) {
        e.preventDefault();
        e.stopPropagation();
        clearSearch({ focus: true, refresh: true });
      }
    }
  });

  els.btnClearSearch.addEventListener('click', () => {
    clearSearch({ focus: true, refresh: true });
  });

  els.btnClearSearchBanner.addEventListener('click', () => {
    clearSearch({ focus: true, refresh: true });
  });

  els.btnHideBlankIdle.addEventListener('click', () => {
    const next = !Boolean(state.uiPrefs?.hideBlankIdleSessions);
    setUiPref('hideBlankIdleSessions', next);
  });

  els.btnOnlineOnly.addEventListener('click', () => {
    state.onlineOnly = !state.onlineOnly;
    renderAll();
  });

  els.btnToggleSessions.addEventListener('click', () => {
    state.sessionsExpanded = !state.sessionsExpanded;
    renderSessions();
  });

  els.btnClearSessionFilter.addEventListener('click', () => {
    clearSessionSelection();
  });

  els.kindFilterGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-kind-filter]');
    if (!btn || !btn.dataset.kindFilter) return;
    state.kindFilter = btn.dataset.kindFilter;
    renderTimeline();
  });

  els.btnFoldEdits.addEventListener('click', () => {
    const current = state.uiPrefs?.collapseFileEdits !== false;
    setUiPref('collapseFileEdits', !current);
  });

  els.composerQuickChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.quick-chip-btn[data-quick-chip]');
    if (!btn) return;
    applyQuickChip(btn.dataset.quickChip);
  });

  els.composerChannel.addEventListener('change', (e) => {
    state.composerChannel = e.target.value || 'global';
    state.composerChannelTouched = true;
    state.clearConfirmChannel = null;
    renderComposer();
  });

  els.composerTarget.addEventListener('change', (e) => {
    state.composerTarget = e.target.value || '';
    const activeTopic = getSelectedTopic();
    const inTopic = Boolean(state.selectedTopicId);
    const effectiveChannel = (inTopic && activeTopic)
      ? activeTopic.channel
      : (els.composerChannel.value || state.composerChannel || 'global');
    renderComposerDeliveryHint(effectiveChannel, activeTopic, inTopic);
  });

  els.btnCopyWatchCmd.addEventListener('click', copyWatchCommand);

  els.composerPriority.addEventListener('click', () => {
    state.composerPriority = state.composerPriority === 'urgent' ? 'normal' : 'urgent';
    renderComposer();
  });

  els.composerRequireAck.addEventListener('click', () => {
    state.composerRequireAck = !state.composerRequireAck;
    renderComposer();
  });

  els.composerCopy.addEventListener('click', copyMarkdown);

  els.composerClear.addEventListener('click', () => {
    if (state.selectedTopicId) {
      state.clearConfirmTopicId = state.selectedTopicId;
      state.clearConfirmChannel = getClearTargetChannel();
    } else {
      state.clearConfirmTopicId = null;
      state.clearConfirmChannel = getClearTargetChannel();
    }
    renderComposer();
  });

  els.btnConfirmClear.addEventListener('click', confirmClearChannel);

  els.btnCancelClear.addEventListener('click', () => {
    state.clearConfirmChannel = null;
    state.clearConfirmTopicId = null;
    renderComposer();
  });

  els.composerSend.addEventListener('click', sendHumanMessage);

  els.composerInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendHumanMessage();
    }
  });

  els.btnCloseModal.addEventListener('click', closeMarkdownModal);
  els.btnDoneModal.addEventListener('click', closeMarkdownModal);
  els.btnSelectModal.addEventListener('click', () => {
    els.markdownModalText.focus();
    els.markdownModalText.select();
  });
  els.markdownModal.addEventListener('click', (e) => {
    if (e.target === els.markdownModal) closeMarkdownModal();
  });

  els.btnSubmitChannel.addEventListener('click', submitChannelModal);
  els.btnCancelChannel.addEventListener('click', () => closeChannelModal());
  els.btnCloseChannelModal.addEventListener('click', () => closeChannelModal());
  els.channelModal.addEventListener('click', (e) => {
    if (e.target === els.channelModal) closeChannelModal();
  });
  els.inputChannelName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitChannelModal();
    }
  });

  els.selectTopicChannel.addEventListener('change', () => {
    const checked = new Set(getCheckedMemberIds(els.topicModalMembers));
    renderMemberCheckboxes(els.topicModalMembers, checked, {
      channelForTag: els.selectTopicChannel.value || null,
    });
  });
  els.btnSubmitTopic.addEventListener('click', submitTopicModal);
  els.btnCancelTopic.addEventListener('click', () => closeTopicModal());
  els.btnCloseTopicModal.addEventListener('click', () => closeTopicModal());
  els.topicModal.addEventListener('click', (e) => {
    if (e.target === els.topicModal) closeTopicModal();
  });
  els.inputTopicTitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitTopicModal();
    }
  });

  els.btnSubmitTask.addEventListener('click', submitTaskModal);
  els.btnCancelTask.addEventListener('click', () => closeTaskModal());
  els.btnCloseTaskModal.addEventListener('click', () => closeTaskModal());
  els.taskModal.addEventListener('click', (e) => {
    if (e.target === els.taskModal) closeTaskModal();
  });
  els.inputTaskTitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitTaskModal();
    }
  });

  els.btnMembersSelectOnline.addEventListener('click', () => {
    const boxes = els.membersModalList.querySelectorAll('input[type="checkbox"][data-member-id]');
    for (const box of boxes) {
      if (box.dataset.online === 'true') box.checked = true;
    }
  });
  els.btnMembersClearAll.addEventListener('click', () => {
    const boxes = els.membersModalList.querySelectorAll('input[type="checkbox"][data-member-id]');
    for (const box of boxes) {
      box.checked = false;
    }
  });
  els.btnSubmitMembers.addEventListener('click', submitMembersModal);
  els.btnCancelMembers.addEventListener('click', () => closeMembersModal());
  els.btnCloseMembersModal.addEventListener('click', () => closeMembersModal());
  els.membersModal.addEventListener('click', (e) => {
    if (e.target === els.membersModal) closeMembersModal();
  });

  els.btnCloseWakeupModal.addEventListener('click', closeWakeupModal);
  els.btnDoneWakeupModal.addEventListener('click', closeWakeupModal);
  els.wakeupModal.addEventListener('click', (e) => {
    if (e.target === els.wakeupModal) closeWakeupModal();
  });
  els.btnCopyWakeupCmd.addEventListener('click', copyWatchCommand);
  els.btnWakeupSendCurrent.addEventListener('click', () => {
    sendWatchPromptToCurrent(els.btnWakeupSendCurrent);
  });
  els.btnWakeupSpawnNew.addEventListener('click', () => {
    spawnNewCollaborativeSession('', els.btnWakeupSpawnNew);
  });

  els.playbookScenarios.addEventListener('click', (e) => {
    const card = e.target.closest('.playbook-card[data-playbook-id]');
    if (!card) return;
    setSelectedPlaybook(card.dataset.playbookId);
  });
  els.selectPlaybookChannel.addEventListener('change', () => {
    const checked = new Set(getCheckedMemberIds(els.playbookModalMembers));
    renderMemberCheckboxes(els.playbookModalMembers, checked, {
      channelForTag: els.selectPlaybookChannel.value || null,
    });
  });
  els.btnSubmitPlaybook.addEventListener('click', submitPlaybookModal);
  els.btnCancelPlaybook.addEventListener('click', () => closePlaybookModal());
  els.btnClosePlaybookModal.addEventListener('click', () => closePlaybookModal());
  els.playbookModal.addEventListener('click', (e) => {
    if (e.target === els.playbookModal) closePlaybookModal();
  });
  els.inputPlaybookGoal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitPlaybookModal();
    }
  });

  els.btnSubmitLock.addEventListener('click', submitLockModal);
  els.btnCancelLock.addEventListener('click', () => closeLockModal());
  els.btnCloseLockModal.addEventListener('click', () => closeLockModal());
  els.lockModal.addEventListener('click', (e) => {
    if (e.target === els.lockModal) closeLockModal();
  });
  els.inputLockPaths.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitLockModal();
    }
  });

  els.cliSpawnPresets.addEventListener('click', (e) => {
    const btn = e.target.closest('.cli-preset-btn[data-cli-preset]');
    if (!btn) return;
    setCliSpawnPreset(btn.dataset.cliPreset);
  });
  els.cliSpawnRoleChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.role-preset-chip[data-cli-role]');
    if (!chip) return;
    const role = chip.dataset.cliRole || '';
    if (state.cliSpawnPreset !== 'single') {
      setCliSpawnPreset('single');
    }
    els.cliSpawnAlias.value = role;
    for (const c of els.cliSpawnRoleChips.querySelectorAll('.role-preset-chip')) {
      c.classList.toggle('is-selected', c === chip);
    }
    els.cliSpawnAlias.focus();
  });
  els.btnRefreshCliEnv.addEventListener('click', () => {
    loadCliEnvironment({ refresh: true });
  });
  els.btnSubmitCliSpawn.addEventListener('click', submitCliSpawnModal);
  els.btnCancelCliSpawn.addEventListener('click', () => closeCliSpawnModal());
  els.btnCloseCliSpawnModal.addEventListener('click', () => closeCliSpawnModal());
  els.cliSpawnModal.addEventListener('click', (e) => {
    if (e.target === els.cliSpawnModal) closeCliSpawnModal();
  });

  els.btnRefreshCliImport.addEventListener('click', discoverCliSessions);
  els.btnCloseCliImportModal.addEventListener('click', () => closeCliImportModal());
  els.btnDoneCliImport.addEventListener('click', () => closeCliImportModal());
  els.cliImportModal.addEventListener('click', (e) => {
    if (e.target === els.cliImportModal) closeCliImportModal();
  });
  els.btnCopyCliCmdNew.addEventListener('click', () => {
    copyCliTerminalCommand('agy', '复制外部终端启动命令');
  });
  els.btnCopyCliCmdResume.addEventListener('click', () => {
    const example = els.cliImportResumeExample.textContent?.trim() || 'agy -r <id>';
    copyCliTerminalCommand(example, '复制外部终端恢复命令');
  });

  els.btnCloseCliConsoleModal.addEventListener('click', closeCliConsoleModal);
  els.cliConsoleModal.addEventListener('click', (e) => {
    if (e.target === els.cliConsoleModal) closeCliConsoleModal();
  });
  els.cliConsolePerm.addEventListener('change', (e) => {
    const mode = e.target.value === 'auto_all' ? 'auto_all' : 'safe';
    configureCliConsoleSession({ permissionMode: mode });
  });
  els.btnCliConsoleAutowake.addEventListener('click', () => {
    const sess = getCliConsoleTargetSession();
    if (!sess) return;
    configureCliConsoleSession({ autoWake: !Boolean(sess.cliAutoWake) });
  });
  els.btnCliConsoleCopyCmd.addEventListener('click', () => {
    const sess = getCliConsoleTargetSession();
    if (!sess?.conversationId) return;
    copyCliTerminalCommand(`agy -r ${sess.conversationId}`, '复制恢复终端命令');
  });
  els.btnCliConsoleStop.addEventListener('click', () => {
    const sess = getCliConsoleTargetSession();
    if (sess) stopCliWorker(sess);
  });
  els.btnCliConsoleSend.addEventListener('click', sendCliConsoleInstruction);
  els.cliConsoleInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendCliConsoleInstruction();
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      els.searchInput.focus();
      els.searchInput.select();
      return;
    }

    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const active = document.activeElement;
      const tag = active?.tagName;
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable;
      if (!isEditable) {
        e.preventDefault();
        els.searchInput.focus();
        els.searchInput.select();
        return;
      }
    }

    if (e.key !== 'Escape') return;
    if (!els.cliConsoleModal.hidden) closeCliConsoleModal();
    else if (!els.cliImportModal.hidden) closeCliImportModal();
    else if (!els.cliSpawnModal.hidden) closeCliSpawnModal();
    else if (!els.lockModal.hidden) closeLockModal();
    else if (!els.playbookModal.hidden) closePlaybookModal();
    else if (!els.wakeupModal.hidden) closeWakeupModal();
    else if (!els.channelModal.hidden) closeChannelModal();
    else if (!els.topicModal.hidden) closeTopicModal();
    else if (!els.taskModal.hidden) closeTaskModal();
    else if (!els.membersModal.hidden) closeMembersModal();
    else if (!els.markdownModal.hidden) closeMarkdownModal();
    else if (state.clearConfirmChannel || state.clearConfirmTopicId) {
      state.clearConfirmChannel = null;
      state.clearConfirmTopicId = null;
      renderComposer();
    } else if (state.resolveBarOpen) {
      state.resolveBarOpen = false;
      renderTopicThreadHeader();
    } else if (state.searchQuery.trim() || els.searchInput.value) {
      clearSearch({ focus: false, refresh: true });
    }
  });

  window.addEventListener('resize', () => {
    renderSessions();
    if (!state.selectedTopicId && state.channelSubView === 'tasks') {
      renderTasksView();
    }
  });
}

const app = new App({ name: '多会话同步控制台', version: '3.1.0' }, {});

const fxRuntime = {
  initialized: false,
  rafId: 0,
  width: 0,
  height: 0,
  dpr: 1,
  nodes: [],
  bursts: [],
  rings: [],
  pointer: { x: -9999, y: -9999, active: false },
  lastFrameAt: 0,
};

function isFxEnabled() {
  return state.uiPrefs?.fxEnabled !== false;
}

function getFxPalette() {
  const explicitTheme = document.documentElement?.dataset?.theme;
  const isLight = explicitTheme === 'light' || (
    explicitTheme !== 'dark' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  if (isLight) {
    return {
      isLight: true,
      nodes: ['37, 99, 235', '124, 58, 237', '13, 148, 136'],
      presets: {
        cyan: ['2, 132, 199', '79, 70, 229', '56, 189, 248'],
        violet: ['124, 58, 237', '99, 102, 241', '14, 165, 233'],
        emerald: ['5, 150, 105', '16, 185, 129', '14, 165, 233'],
      },
    };
  }
  return {
    isLight: false,
    nodes: ['56, 189, 248', '167, 139, 250', '52, 211, 153'],
    presets: {
      cyan: ['56, 189, 248', '99, 102, 241', '224, 242, 254'],
      violet: ['167, 139, 250', '192, 132, 252', '56, 189, 248'],
      emerald: ['52, 211, 153', '16, 185, 129', '125, 211, 252'],
    },
  };
}

function seedAmbientNodes(width, height, colors) {
  const area = Math.max(1, width * height);
  const count = Math.max(18, Math.min(48, Math.round(area / 21000)));
  const nodes = [];
  for (let i = 0; i < count; i++) {
    nodes.push({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.42,
      vy: (Math.random() - 0.5) * 0.42,
      r: 1.25 + Math.random() * 1.45,
      color: colors[i % colors.length],
      phase: Math.random() * Math.PI * 2,
    });
  }
  return nodes;
}

function resizeFxCanvases() {
  if (!els.appShell || !els.fxBgCanvas || !els.fxBurstCanvas) return false;
  const rect = els.appShell.getBoundingClientRect();
  const w = Math.max(0, Math.round(rect.width || window.innerWidth || 0));
  const h = Math.max(0, Math.round(rect.height || window.innerHeight || 0));
  if (w === 0 || h === 0) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (w !== fxRuntime.width || h !== fxRuntime.height || dpr !== fxRuntime.dpr) {
    fxRuntime.width = w;
    fxRuntime.height = h;
    fxRuntime.dpr = dpr;
    for (const canvas of [els.fxBgCanvas, els.fxBurstCanvas]) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const palette = getFxPalette();
    if (fxRuntime.nodes.length === 0) {
      fxRuntime.nodes = seedAmbientNodes(w, h, palette.nodes);
    } else {
      const targetCount = Math.max(18, Math.min(48, Math.round((w * h) / 21000)));
      for (const n of fxRuntime.nodes) {
        if (n.x > w) n.x = Math.random() * w;
        if (n.y > h) n.y = Math.random() * h;
      }
      while (fxRuntime.nodes.length < targetCount) {
        fxRuntime.nodes.push(...seedAmbientNodes(w, h, palette.nodes).slice(0, 1));
      }
      if (fxRuntime.nodes.length > targetCount) {
        fxRuntime.nodes.length = targetCount;
      }
    }
  }
  return true;
}

function spawnParticleBurst(targetElOrCoords, preset = 'cyan') {
  if (!isFxEnabled()) return;
  if (!fxRuntime.initialized) initParticleFxEngine();
  resizeFxCanvases();
  const w = fxRuntime.width || window.innerWidth || 800;
  const h = fxRuntime.height || window.innerHeight || 600;
  const shellRect = els.appShell ? els.appShell.getBoundingClientRect() : { left: 0, top: 0 };

  let cx = w * 0.5;
  let cy = h * 0.5;
  if (targetElOrCoords && typeof targetElOrCoords.getBoundingClientRect === 'function') {
    const r = targetElOrCoords.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      cx = r.left + r.width * 0.5 - shellRect.left;
      cy = r.top + r.height * 0.5 - shellRect.top;
    }
  } else if (targetElOrCoords && typeof targetElOrCoords.x === 'number' && typeof targetElOrCoords.y === 'number') {
    cx = targetElOrCoords.x;
    cy = targetElOrCoords.y;
  }

  const palette = getFxPalette();
  const colors = palette.presets[preset] || palette.presets.cyan;
  fxRuntime.rings.push({
    x: cx,
    y: cy,
    r: 4,
    maxR: 56,
    alpha: 0.9,
    color: colors[0],
  });

  const count = 26;
  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
    const speed = 1.9 + Math.random() * 4.1;
    fxRuntime.bursts.push({
      x: cx,
      y: cy,
      px: cx,
      py: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 0.45,
      r: 1.4 + Math.random() * 2.1,
      alpha: 0.95,
      decay: 0.02 + Math.random() * 0.016,
      color: colors[i % colors.length],
    });
  }
  syncParticleFxState();
}

function drawFxFrame(ts) {
  fxRuntime.rafId = 0;
  if (!isFxEnabled() || document.visibilityState === 'hidden') return;
  if (!resizeFxCanvases()) return;

  const dt = fxRuntime.lastFrameAt ? Math.min(2.2, Math.max(0.5, (ts - fxRuntime.lastFrameAt) / 16.6667)) : 1;
  fxRuntime.lastFrameAt = ts;

  const w = fxRuntime.width;
  const h = fxRuntime.height;
  const dpr = fxRuntime.dpr;
  const palette = getFxPalette();
  const hasHyperActivity = state.sessions.some((s) => s.runState === 'running') ||
    (state.activeCliJobs || []).some((j) => j.status === 'spawning');
  const speedScale = (hasHyperActivity ? 1.75 : 1) * dt;

  const bgCtx = els.fxBgCanvas?.getContext('2d');
  if (bgCtx) {
    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgCtx.clearRect(0, 0, w, h);

    const nodes = fxRuntime.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      n.phase += 0.018 * speedScale;
      if (fxRuntime.pointer.active) {
        const dx = fxRuntime.pointer.x - n.x;
        const dy = fxRuntime.pointer.y - n.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 6 && dist < 135) {
          const force = (1 - dist / 135) * 0.045 * dt;
          n.vx += (-dy / dist) * force + (dx / dist) * force * 0.25;
          n.vy += (dx / dist) * force + (dy / dist) * force * 0.25;
        }
      }
      n.vx *= 0.996;
      n.vy *= 0.996;
      const maxSpeed = hasHyperActivity ? 0.95 : 0.62;
      const sp = Math.hypot(n.vx, n.vy);
      if (sp > maxSpeed) {
        n.vx = (n.vx / sp) * maxSpeed;
        n.vy = (n.vy / sp) * maxSpeed;
      }
      n.x += n.vx * speedScale;
      n.y += n.vy * speedScale;
      if (n.x < 0) { n.x = 0; n.vx = Math.abs(n.vx); }
      else if (n.x > w) { n.x = w; n.vx = -Math.abs(n.vx); }
      if (n.y < 0) { n.y = 0; n.vy = Math.abs(n.vy); }
      else if (n.y > h) { n.y = h; n.vy = -Math.abs(n.vy); }
    }

    const linkDist = 112;
    bgCtx.lineWidth = 0.85;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist >= linkDist) continue;
        const alpha = (1 - dist / linkDist) * (palette.isLight ? 0.26 : 0.28);
        bgCtx.strokeStyle = `rgba(${a.color}, ${alpha.toFixed(3)})`;
        bgCtx.beginPath();
        bgCtx.moveTo(a.x, a.y);
        bgCtx.lineTo(b.x, b.y);
        bgCtx.stroke();

        if (hasHyperActivity && ((i + j) % 7 === 0)) {
          const t = (a.phase * 0.45) % 1;
          const px = a.x + (b.x - a.x) * t;
          const py = a.y + (b.y - a.y) * t;
          bgCtx.fillStyle = `rgba(${palette.nodes[0]}, ${(alpha * 2.4).toFixed(3)})`;
          bgCtx.beginPath();
          bgCtx.arc(px, py, 1.4, 0, Math.PI * 2);
          bgCtx.fill();
        }
      }

      if (fxRuntime.pointer.active) {
        const pDist = Math.hypot(a.x - fxRuntime.pointer.x, a.y - fxRuntime.pointer.y);
        if (pDist < 135) {
          const pAlpha = (1 - pDist / 135) * (palette.isLight ? 0.34 : 0.4);
          bgCtx.strokeStyle = `rgba(${palette.nodes[0]}, ${pAlpha.toFixed(3)})`;
          bgCtx.beginPath();
          bgCtx.moveTo(a.x, a.y);
          bgCtx.lineTo(fxRuntime.pointer.x, fxRuntime.pointer.y);
          bgCtx.stroke();
        }
      }
    }

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const pulse = 0.72 + Math.sin(n.phase) * 0.28;
      const baseAlpha = (palette.isLight ? 0.52 : 0.65) * pulse;
      bgCtx.fillStyle = `rgba(${n.color}, ${baseAlpha.toFixed(3)})`;
      bgCtx.beginPath();
      bgCtx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      bgCtx.fill();
    }
  }

  const burstCtx = els.fxBurstCanvas?.getContext('2d');
  if (burstCtx) {
    burstCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    burstCtx.clearRect(0, 0, w, h);

    for (let i = fxRuntime.rings.length - 1; i >= 0; i--) {
      const ring = fxRuntime.rings[i];
      ring.r += (ring.maxR - ring.r) * 0.14 * dt + 0.9 * dt;
      ring.alpha -= 0.036 * dt;
      if (ring.alpha <= 0.02 || ring.r >= ring.maxR) {
        fxRuntime.rings.splice(i, 1);
        continue;
      }
      burstCtx.strokeStyle = `rgba(${ring.color}, ${ring.alpha.toFixed(3)})`;
      burstCtx.lineWidth = 2.1;
      burstCtx.beginPath();
      burstCtx.arc(ring.x, ring.y, ring.r, 0, Math.PI * 2);
      burstCtx.stroke();
    }

    for (let i = fxRuntime.bursts.length - 1; i >= 0; i--) {
      const p = fxRuntime.bursts[i];
      p.px = p.x;
      p.py = p.y;
      p.vx *= Math.pow(0.94, dt);
      p.vy = p.vy * Math.pow(0.94, dt) - 0.02 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.alpha -= p.decay * dt;
      if (p.alpha <= 0.02) {
        fxRuntime.bursts.splice(i, 1);
        continue;
      }
      burstCtx.strokeStyle = `rgba(${p.color}, ${(p.alpha * 0.72).toFixed(3)})`;
      burstCtx.lineWidth = Math.max(1, p.r * 0.75);
      burstCtx.beginPath();
      burstCtx.moveTo(p.px, p.py);
      burstCtx.lineTo(p.x, p.y);
      burstCtx.stroke();

      burstCtx.fillStyle = `rgba(${p.color}, ${p.alpha.toFixed(3)})`;
      burstCtx.beginPath();
      burstCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      burstCtx.fill();
    }
  }

  fxRuntime.rafId = requestAnimationFrame(drawFxFrame);
}

function syncParticleFxState() {
  if (!fxRuntime.initialized) return;
  const active = isFxEnabled() && document.visibilityState !== 'hidden';
  if (!active) {
    if (fxRuntime.rafId) {
      cancelAnimationFrame(fxRuntime.rafId);
      fxRuntime.rafId = 0;
    }
    fxRuntime.lastFrameAt = 0;
    for (const canvas of [els.fxBgCanvas, els.fxBurstCanvas]) {
      const ctx = canvas?.getContext('2d');
      if (ctx && canvas) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    return;
  }
  if (!fxRuntime.rafId) {
    resizeFxCanvases();
    fxRuntime.rafId = requestAnimationFrame(drawFxFrame);
  }
}

function initParticleFxEngine() {
  if (fxRuntime.initialized) return;
  fxRuntime.initialized = true;
  if (typeof ResizeObserver === 'function' && els.appShell) {
    const ro = new ResizeObserver(() => resizeFxCanvases());
    ro.observe(els.appShell);
  }
  window.addEventListener('resize', resizeFxCanvases);
  window.addEventListener('pointermove', (e) => {
    if (!els.appShell || !isFxEnabled()) return;
    const rect = els.appShell.getBoundingClientRect();
    fxRuntime.pointer.x = e.clientX - rect.left;
    fxRuntime.pointer.y = e.clientY - rect.top;
    fxRuntime.pointer.active = true;
  });
  window.addEventListener('pointerleave', () => {
    fxRuntime.pointer.active = false;
  });
  document.addEventListener('visibilitychange', syncParticleFxState);
  syncParticleFxState();
}

// Register all SDK handlers BEFORE connect() so no host notification is missed.
app.ontoolinput = (params) => {
  const ch = params?.arguments?.channel;
  if (typeof ch === 'string' && ch.trim()) {
    state.requestedChannel = ch.trim().toLowerCase();
  }
};

app.ontoolresult = (result) => {
  if (result?.isError) {
    setBanner(`工具返回错误：${extractResultText(result) || '未知错误'}`);
    return;
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    applySnapshot(result.structuredContent, {
      resetUnread: !state.hasInitialSnapshot,
      forceScroll: !state.hasInitialSnapshot,
    });
  } else if (state.connected) {
    refreshSnapshot({ full: true });
  }
};

app.ontoolcancelled = (params) => {
  const reason = params?.reason ? `（${params.reason}）` : '';
  setBanner(`工具执行已取消${reason}`);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  initParticleFxEngine();
  wireEvents();
  renderAll();
  try {
    await app.connect();
    state.connected = true;
    applyHostContext(app.getHostContext());
    state.hostCapabilities = app.getHostCapabilities() || {};
    renderAll();

    setTimeout(() => {
      if (!state.hasInitialSnapshot && state.connected) {
        refreshSnapshot({ full: true, forceScroll: true });
      }
    }, 150);

    setInterval(() => {
      if (!state.autoRefresh || !state.connected || state.polling || state.searchQuery.trim()) return;
      state.pollTick += 1;
      const hasPendingDelivery = state.messages.some(
        (m) =>
          (m.kind !== 'file_edit' && m.delivery && ['pending_wakeup', 'queued_idle', 'partial'].includes(m.delivery.state)) ||
          (m.requireAck && (!Array.isArray(m.acks) || m.acks.every((a) => a.status !== 'done')))
      );
      const full = state.pollTick % FULL_SYNC_EVERY_TICKS === 0 || !state.hasInitialSnapshot || hasPendingDelivery;
      refreshSnapshot({ full });
    }, POLL_INTERVAL_MS);
  } catch (err) {
    setBanner(`无法连接宿主通道：${err instanceof Error ? err.message : String(err)}`);
  }
}

init();

