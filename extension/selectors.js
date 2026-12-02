// DOM hooks for Teams v2 on teams.live.com (checked 2026-12-02). Teams changes its DOM
// without notice; when sync stops, fix the selectors here first.
window.TEAMS_SYNC_SELECTORS = {
  chatHeader: '[id^="chat-header-"]', // id = chat-header-<chatId>
  chatHeaderPrefix: 'chat-header-',
  chatTitle: '[data-tid="chat-title"]',
  message: '[data-tid="chat-pane-message"][data-mid]', // data-mid = message id
  myMessageClass: 'fui-ChatMyMessage', // own messages: right-aligned bubble, no avatar
  messageWrapper: '[data-testid="message-wrapper"]',
  personMri: '[data-person-mri]',
  authorId: mid => `author-${mid}`,
  contentId: mid => `content-${mid}`,
  timestampId: mid => `timestamp-${mid}`,
  meAvatar: '[data-tid="me-control-avatar-trigger"]',
  sidebarTitlePrefix: 'title-chat-list-item_', // + chatId
  sidebarPreviewPrefix: 'message-preview-chat-list-item_',
  sidebarTimePrefix: 'time-chat-list-item_',
  sidebarItem: '[role="treeitem"]',
  editor: '[data-tid="ckeditor"][contenteditable="true"]',
  sendButton: '[data-tid="sendMessageCommands-send"]',
}
