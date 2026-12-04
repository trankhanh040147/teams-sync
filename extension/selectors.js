// DOM hooks for Teams v2 on teams.live.com (checked 2026-12-03). Teams changes its DOM
// without notice; when sync stops (teams_status reports "Teams page: ..."), fix them here first.
window.TEAMS_SYNC_SELECTORS = {
  // open chat
  chatHeader: '[id^="chat-header-"]', // id = chat-header-<chatId>
  chatHeaderPrefix: 'chat-header-',
  chatTitle: '[data-tid="chat-title"]',
  viewport: '[data-tid="message-pane-list-viewport"]',
  // messages
  message: '[data-tid="chat-pane-message"][data-mid]', // data-mid = message id
  myMessageClass: 'fui-ChatMyMessage', // own messages: right-aligned bubble, no avatar
  messageWrapper: '[data-testid="message-wrapper"]',
  personMri: '[data-person-mri]',
  authorId: mid => `author-${mid}`,
  contentId: mid => `content-${mid}`,
  timestampId: mid => `timestamp-${mid}`,
  quote: '[data-message-object="quoted-reply"]',
  quoteCard: '[data-tid="quoted-reply-card"]',
  quoteTime: '[data-tid="quoted-reply-timestamp"]',
  quoteText: '[data-tid="quoted-reply-preview-content"]',
  mention: '[itemtype="http://schema.skype.com/Mention"]',
  emoji: 'img[itemtype="http://schema.skype.com/Emoji"]',
  attachmentGrid: '[data-tid="file-attachment-grid"]',
  attachmentImage: 'img[data-gallery-src], img[data-orig-src]',
  // me
  meAvatar: '[data-tid="me-control-avatar-trigger"]',
  // sidebar
  sidebarTitlePrefix: 'title-chat-list-item_', // + chatId
  sidebarPreviewPrefix: 'message-preview-chat-list-item_',
  sidebarTimePrefix: 'time-chat-list-item_',
  sidebarItem: '[role="treeitem"]',
  // compose
  editor: '[data-tid="ckeditor"][contenteditable="true"]',
  sendButton: '[data-tid$="MessageCommands-send"]', // newMessageCommands-send or sendMessageCommands-send
  fileWellItem: '[data-tid="file-well"] [role="group"]',
  fileWellRemove: '[data-tid="file-well"] button[aria-label="Remove"]',
  attachMediaButton: '[data-tid$="MessageCommands-FilePickerWithImageIcon"]', // "Attach media"
  uploadFromDevice: /upload from this device|from this device|tải lên từ thiết bị|thiết bị này/i, // menu item text
  discardDraftButton: '[data-tid$="MessageCommands-discard-draft"]',
  discardConfirm: /^(discard|hủy bỏ|bỏ)$/i, // confirm button text in the "Discard draft" dialog
  messageActions: '[data-tid="message-actions-container"]',
  messageActionsMore: '[data-tid="message-actions-more"]',
  quotedReplyMenuItem: '[data-tid="message-actions-quoted-reply"]',
}
