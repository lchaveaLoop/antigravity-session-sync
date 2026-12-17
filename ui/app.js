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
  releasingLockIds: new Set(),
  updatingTaskIds: new Set(),
  deletingTaskIds: new Set(),
  ackingSeqs: new Set(),
  membersModalContext: null,
  modalSubmitInFlight: false,
  bannerText: '',
};

const els = {
  surfaceModeBadge: document.getElementById('surface-mode-badge'),
  livePill: document.getElementById('live-pill'),
  livePillText: document.getElementById('live-pill-text'),
  summaryBadge: document.getElementById('summary-badge'),
  btnAutoRefresh: document.getElementById('btn-auto-refresh'),
  btnRefresh: document.getElementById('btn-refresh'),
  channelTabs: document.getElementById('channel-tabs'),
  btnNewChannel: document.getElementById('btn-new-channel'),
  searchInput: document.getElementById('search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  statusBanner: document.getElementById('status-banner'),
  sessionsPanel: document.querySelector('.sessions-panel'),
  sessionsCount: document.getElementById('sessions-count'),
  btnOnlineOnly: document.getElementById('btn-online-only'),
  btnToggleSessions: document.getElementById('btn-toggle-sessions'),
  sessionsList: document.getElementById('sessions-list'),
  sessionDetailDrawer: document.getElementById('session-detail-drawer'),
  messagesCount: document.getElementById('messages-count'),
  sessionFilterChip: document.getElementById('session-filter-chip'),
  sessionFilterText: document.getElementById('session-filter-text'),
  btnClearSessionFilter: document.getElementById('btn-clear-session-filter'),
  kindFilterGroup: document.getElementById('kind-filter-group'),
  timelineMeta: document.getElementById('timeline-meta'),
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
  tasksList: document.getElementById('tasks-list'),
  locksView: document.getElementById('locks-view'),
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
    return {
      label: '执行中',
      cls: 'status-online status-running',
      title: '会话正在执行，可实时收到 [SessionSync] 注入',
    };
  }
  if (s?.runState === 'watching') {
    return {
      label: '值守待命',
      cls: 'status-watching',
      title: '后台值守在线（0 Token 休眠），发消息预计 1 秒内自动唤醒',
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
  if (!chOrName) return '#global';
  if (typeof chOrName === 'object') {
    return chOrName.displayName || `#${chOrName.name}`;
  }
  const found = getChannelObj(chOrName);
  if (found && found.displayName) return found.displayName;
  return `#${chOrName}`;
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

function getFilteredSessions() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.sessions.filter((s) => {
    if (state.onlineOnly && s.status !== 'online') {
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
  if (!state.hasInitialSnapshot) {
    els.summaryBadge.textContent = '等待同步数据…';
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
    btn.title = `${label}${ch.description ? ` - ${ch.description}` : ''}（${ch.messageCount} 条消息，${ch.activeSessionCount} 个活跃会话）`;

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

function buildSessionCardElement(s, { isDetailDrawer = false, chipOnly = false } = {}) {
  const card = document.createElement('div');
  const isSelected = state.selectedSessionId === s.conversationId;
  card.className = `session-card${isSelected && !isDetailDrawer ? ' is-selected' : ''}`;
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

  const meta = sessionStateMeta(s);
  const badge = document.createElement('span');
  badge.className = `status-badge ${meta.cls}`;
  badge.textContent = meta.label;
  badge.title = `${meta.title}（最后活跃：${formatAgo(s.lastSeenAgoSec)}）`;

  head.append(identity, badge);
  card.appendChild(head);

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

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 48;
    input.className = 'rename-input';
    input.value = state.editingAliasDraft;
    input.placeholder = '输入新别名…';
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

    form.append(input, saveBtn, cancelBtn);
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

    if (s.runState === 'watching') {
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
    }

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn btn-xs btn-ghost';
    renameBtn.textContent = '改名';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startRename(s);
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

    actions.append(renameBtn, mentionBtn);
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
      pill.textContent = chLabel;
      pill.title = `切换到频道 ${chLabel}`;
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
      filesList.appendChild(fileBtn);
    }

    filesWrap.append(filesLabel, filesList);
    body.appendChild(filesWrap);
  }

  card.appendChild(body);
  return card;
}

function renderSessions() {
  const activeRenameEl = document.activeElement?.dataset?.renameInput;
  if (activeRenameEl && state.editingSessionId === activeRenameEl) {
    return;
  }

  const sessions = getFilteredSessions();
  els.sessionsCount.textContent = String(sessions.length);
  els.btnOnlineOnly.classList.toggle('is-active', state.onlineOnly);
  els.btnOnlineOnly.setAttribute('aria-pressed', String(state.onlineOnly));
  els.sessionsPanel.classList.toggle('is-expanded', state.sessionsExpanded);
  els.btnToggleSessions.textContent = state.sessionsExpanded ? '收起详情' : '展开详情';
  els.btnToggleSessions.setAttribute('aria-expanded', String(state.sessionsExpanded));

  if (sessions.length === 0) {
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
  for (const s of sessions) {
    const card = buildSessionCardElement(s, { chipOnly: isCompactMobile });
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input, a, select, textarea, .rename-form')) return;
      toggleSessionSelection(s);
    });
    frag.appendChild(card);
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
  chBadge.textContent = getChannelLabel(t.channel);
  chBadge.title = `切换到频道 ${getChannelLabel(t.channel)}`;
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

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-xs btn-ghost-danger btn-delete-task';
  delBtn.dataset.taskId = t.taskId;
  delBtn.textContent = state.deletingTaskIds.has(t.taskId) ? '删除中…' : '删除';
  delBtn.disabled = inFlight;
  delBtn.addEventListener('click', () => {
    deleteTaskFromUi(t.taskId);
  });

  footer.append(select, delBtn);
  card.appendChild(footer);
  return card;
}

function renderTasksView(filteredTasks = getFilteredTasks()) {
  const filterButtons = els.taskStatusFilterGroup.querySelectorAll('[data-task-status-filter]');
  for (const btn of filterButtons) {
    const active = btn.dataset.taskStatusFilter === state.taskStatusFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  const isNarrow = window.innerWidth < 900;
  if (isNarrow && filteredTasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.searchQuery
      ? '没有匹配当前搜索条件的任务'
      : '暂无协同任务，可点击「+ 新建任务」创建';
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
    empty.textContent = '当前筛选状态下暂无任务';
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
    empty.textContent = state.searchQuery
      ? '没有匹配当前搜索条件的活跃文件锁'
      : '当前暂无活跃文件锁（会话可通过 sync_lock 锁定待编辑文件）';
    els.locksList.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const lock of filteredLocks) {
    const isAdvisory = lock.mode === 'advisory';
    const card = document.createElement('article');
    card.className = `lock-card ${isAdvisory ? 'is-advisory' : 'is-exclusive'}`;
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
    ownerAlias.textContent = `@${lock.ownerAlias || matchedSess?.alias || getSessionAlias(lock.ownerId)}`;
    ownerGroup.appendChild(ownerAlias);

    const stateSource = matchedSess || {
      runState: lock.ownerRunState || 'idle',
      status: (lock.ownerRunState === 'running' || lock.ownerRunState === 'watching') ? 'online' : 'idle',
    };
    const stMeta = sessionStateMeta(stateSource);
    const stBadge = document.createElement('span');
    stBadge.className = `status-badge ${stMeta.cls}`;
    stBadge.textContent = stMeta.label;
    ownerGroup.appendChild(stBadge);

    if (lock.channel) {
      const chBadge = document.createElement('span');
      chBadge.className = 'badge badge-channel';
      chBadge.textContent = getChannelLabel(lock.channel);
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

  els.kindFilterGroup.hidden = inTopicsList || inTasksView || inLocksView;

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

  const frag = document.createDocumentFragment();
  for (const m of messages) {
    const card = document.createElement('article');
    const classes = ['msg-card'];
    if (m.priority === 'urgent') classes.push('is-urgent');
    if (m.kind === 'file_edit') classes.push('is-file-edit');
    if (m.kind === 'conflict') classes.push('is-conflict');
    if (m.senderId === 'human-ui') classes.push('is-human');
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
    const chLabel = getChannelLabel(m.channel);
    chBadge.textContent = chLabel;
    chBadge.title = `切换到频道 ${chLabel}`;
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

    if (ackBar) {
      card.append(header, bodyEl, ackBar, actions);
    } else {
      card.append(header, bodyEl, actions);
    }
    frag.appendChild(card);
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
      if (target.runState === 'watching') {
        text = `✓ ${name} 正在值守待命，发消息约 1 秒内自动唤醒`;
        tone = 'is-ready';
        showCopyCmd = false;
      } else if (target.runState === 'running') {
        text = `✓ ${name} 正在执行中，下一轮思考自动注入`;
        tone = 'is-ready';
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
    const watching = scopeSessions.filter((s) => s.runState === 'watching').length;
    const running = scopeSessions.filter((s) => s.runState === 'running').length;
    if (running + watching > 0) {
      text = `✓ 当前范围内有 ${watching} 个值守、${running} 个执行中会话，消息发出后将自动投递`;
      tone = 'is-ready';
      showCopyCmd = false;
    } else if (scopeSessions.length > 0) {
      text = '⚠ 当前范围内会话均已空闲，发送后仅排队待读';
      tone = 'is-warn';
      showCopyCmd = true;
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
  renderChannelContextAndTopics();
  renderTopicThreadHeader();
  renderTimeline({ scrollToBottom });
  renderComposer();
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

  const scopeLabel = state.selectedChannel === '__all__' ? '全部频道' : getChannelLabel(state.selectedChannel);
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

function openTopicModal() {
  const chNames = Array.from(new Set([
    ...state.channels.map((c) => c.name),
    state.selectedChannel !== '__all__' ? state.selectedChannel : '',
    state.composerChannel || 'global',
  ].filter(Boolean)));

  const optFrag = document.createDocumentFragment();
  for (const name of chNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = getChannelLabel(name);
    optFrag.appendChild(opt);
  }
  els.selectTopicChannel.replaceChildren(optFrag);
  const defaultCh = state.selectedChannel !== '__all__'
    ? state.selectedChannel
    : (chNames.includes(state.composerChannel) ? state.composerChannel : chNames[0]);
  els.selectTopicChannel.value = defaultCh;

  els.inputTopicTitle.value = '';
  els.inputTopicInitial.value = '';
  renderMemberCheckboxes(els.topicModalMembers, new Set(), { channelForTag: defaultCh });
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

function openTaskModal() {
  const chNames = Array.from(new Set([
    ...state.channels.map((c) => c.name),
    state.selectedChannel !== '__all__' ? state.selectedChannel : '',
    state.composerChannel || 'global',
  ].filter(Boolean)));

  const chFrag = document.createDocumentFragment();
  for (const name of chNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = getChannelLabel(name);
    chFrag.appendChild(opt);
  }
  els.selectTaskChannel.replaceChildren(chFrag);
  const defaultCh = state.selectedChannel !== '__all__'
    ? state.selectedChannel
    : (chNames.includes(state.composerChannel) ? state.composerChannel : chNames[0]);
  els.selectTaskChannel.value = defaultCh || 'global';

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
  els.selectTaskAssignee.value = '';

  els.inputTaskTitle.value = '';
  els.inputTaskDesc.value = '';
  els.selectTaskPriority.value = 'normal';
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

  els.btnNewTopic.addEventListener('click', openTopicModal);
  els.btnNewTask.addEventListener('click', openTaskModal);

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
    if (!els.channelModal.hidden) closeChannelModal();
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

const app = new App({ name: '多会话同步控制台', version: '1.0.0' }, {});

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

