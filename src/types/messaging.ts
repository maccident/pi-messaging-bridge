// The common communication model. Identifiers are the provider's own, never parsed;
// the facade adds provider and account to every result.

export type Participant = { id: string; name?: string; handle?: string; email?: string };

export type AttachmentRef = { id?: string; name?: string; mime?: string; size?: number };

export type Conversation = {
  id: string;
  kind: "direct" | "group" | "channel" | "email_thread" | "task" | "self";
  name: string;
  unreadCount?: number;
  lastActivity?: string;
  extra?: Record<string, unknown>;
};

export type Message = {
  conversationId: string;
  id: string;
  threadId?: string;
  from: Participant;
  to?: Participant[];
  cc?: Participant[];
  subject?: string;
  text: string;
  sentAt: string;
  outgoing: boolean;
  attachments: AttachmentRef[];
  labels?: string[];
  /** Set when the body needed cleaning: hidden HTML removed, plain/HTML parts differing, or HTML that failed to parse. */
  contentWarnings?: string[];
  extra?: Record<string, unknown>;
};

export type Page<T> = { items: T[]; nextCursor?: string; source: "live" | "cache"; notes?: string[] };

export type ConversationQuery = { query?: string; unreadOnly?: boolean; limit: number; cursor?: string };

export type MessageQuery = { conversationId: string; threadId?: string; after?: string; before?: string; limit: number; cursor?: string };

export type SearchQuery = { query: string; conversationId?: string; after?: string; before?: string; limit: number; cursor?: string };

export type ContactQuery = { query: string; limit: number };

export type SendRequest = {
  conversationId?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text: string;
  replyTo?: string;
  attachment?: string;
  sendAt?: string;
  mode: "send" | "draft";
};

export type SendReceipt = { status: "sent" | "draft" | "scheduled"; id?: string; scheduledFor?: string; viewUrl?: string; note?: string };

export type AttachmentRequest = { conversationId: string; messageId: string; attachmentId?: string };

export type DownloadedFile = { path: string; name?: string; mime?: string; size?: number };

export type ConversationRef = { conversationId: string; messageId?: string };

export type ScheduledMessage = {
  id: string;
  conversationId: string;
  text: string;
  scheduledFor: string;
  dateCreated?: string;
};

export type ScheduledMessageQuery = { conversationId?: string; limit: number; cursor?: string };

export type ScheduledMessageRef = { conversationId: string; scheduledMessageId: string };
