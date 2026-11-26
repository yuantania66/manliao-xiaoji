import { cookies } from "next/headers";
import { MessageRole, MessageStatus } from "@prisma/client";

import ChatClient, { InitialChatData } from "./chat-client";
import { extractCommittedAssistantMoveEnvelope } from "@/conversation-os";
import { hashToken } from "@/lib/auth";
import { terminalChatSupportRow, terminalChatSupportVisibility } from "@/lib/chat-terminal-support";
import { prisma } from "@/lib/prisma";
import { presentRecoveryApology, presentTerminalChatSupport, recoveryApologyMessageSelect } from "@/services/ai/chatReplyService";
import { chatSupervisionWaitMs } from "@/services/ai/chatSupervisionPreview";
import { ensureProactiveChatGreeting } from "@/services/chat/proactiveGreetingService";

type ChatPageProps = {
  searchParams?: Promise<{
    sessionId?: string;
  }>;
};

const AUTH_TOKEN_KEY = "xinqingAuthToken";
const LOCAL_DEMO_TOKEN_PREFIX = "local_demo_";

const loadInitialChat = async (requestedSessionId?: string): Promise<InitialChatData> => {
  const token = (await cookies()).get(AUTH_TOKEN_KEY)?.value;
  if (!token) return null;
  if (token.startsWith(LOCAL_DEMO_TOKEN_PREFIX)) return null;

  try {
    const session = await prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        expiresAt: true,
        user: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });

    if (!session || session.expiresAt <= new Date() || session.user.status !== "ACTIVE") {
      return null;
    }

    const chatSession =
      requestedSessionId
        ? await prisma.chatSession.findFirst({
            where: {
              id: requestedSessionId,
              userId: session.user.id,
            },
            select: { id: true },
          })
        : await prisma.chatSession.findFirst({
            where: { userId: session.user.id },
            orderBy: { updatedAt: "desc" },
            select: { id: true },
          });

    if (!chatSession) return null;

    const greetingResult = await ensureProactiveChatGreeting({
      sessionId: chatSession.id,
      userId: session.user.id,
      force: true,
    });

    const newestItems = await prisma.chatMessage.findMany({
      where: {
        sessionId: chatSession.id,
        userId: session.user.id,
        contentDeletedAt: null,
        status: { not: MessageStatus.BLOCKED },
        OR: [{ role: { in: [MessageRole.USER, MessageRole.ASSISTANT] } }, terminalChatSupportRow],
        ...terminalChatSupportVisibility(session.user.id, chatSession.id),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
      select: recoveryApologyMessageSelect,
    });
    const hasMore = newestItems.length > 50;
    const items = newestItems.slice(0, 50).reverse();

    return {
      sessionId: chatSession.id,
      hasMore,
      nextCursor: hasMore ? items[0]?.id ?? null : null,
      greetingStatus: greetingResult.status === "retryable_failure"
        ? greetingResult.systemStatus
        : null,
      messages: items.flatMap((item) => {
        const support = presentTerminalChatSupport(item);
        if (item.role !== "USER" && item.role !== "ASSISTANT" && !support.supportFromAssistant) return [];
        return [{
          id: item.id,
          role: item.role.toLowerCase() as "user" | "assistant" | "system",
          text: item.content,
          createdAt: item.createdAt.toISOString(),
          promptVersion: item.aiGeneration?.promptVersion ?? null,
          interactionMoveEnvelope: extractCommittedAssistantMoveEnvelope(
            item.aiGeneration?.executionTrace
          ),
          ...presentRecoveryApology(item),
          ...support,
        }];
      }),
    };
  } catch {
    return null;
  }
};

export default async function ChatPage({ searchParams }: ChatPageProps) {
  const params = await searchParams;
  const initialChat = await loadInitialChat(params?.sessionId);

  return <ChatClient initialChat={initialChat} replyWaitMs={chatSupervisionWaitMs()} />;
}
