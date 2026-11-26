import { MessageRole, MessageStatus, type Prisma } from "@prisma/client";

export const terminalChatSupportPrefix = "chat-support:";

export const terminalChatSupportRow = {
  role: MessageRole.SYSTEM,
  id: { startsWith: terminalChatSupportPrefix },
} satisfies Prisma.ChatMessageWhereInput;

export const excludeTerminalChatSupport = { NOT: terminalChatSupportRow } satisfies Prisma.ChatMessageWhereInput;

export const terminalChatSupportVisibility = (userId: string, sessionId: string): Prisma.ChatMessageWhereInput => ({
  AND: [{ OR: [
    excludeTerminalChatSupport,
    { replyToMessage: { is: {
      userId, sessionId, role: MessageRole.USER, contentDeletedAt: null,
      status: { in: [MessageStatus.SAVED, MessageStatus.REWRITTEN, MessageStatus.FALLBACK] },
    } } },
  ] }],
});
