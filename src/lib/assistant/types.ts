export type Channel = "web" | "email";

/** One message from a user, in the shape every surface hands to the assistant. */
export interface IncomingMessage {
  userId: string;
  channel: Channel;
  text: string;
  subject?: string;
  /** Continue this conversation (web). */
  conversationId?: string;
  /** Provider id of the message; a redelivery with the same id is not processed twice. */
  externalId?: string;
  /** Message-ID of an inbound email. */
  emailMessageId?: string;
  /** Message-IDs this email replies to; used to find its conversation. */
  emailReferences?: string[];
}

export interface AssistantReply {
  conversationId: string;
  userMessageId: string;
  replyId: string;
  text: string;
  /** The message had been received before. */
  duplicate: boolean;
  /** The reply has already been handed to its surface. */
  delivered: boolean;
}

export class ConversationNotFoundError extends Error {
  constructor() {
    super("Conversation not found");
    this.name = "ConversationNotFoundError";
  }
}
