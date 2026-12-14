import type { NextRequest } from "next/server";

import { failFromError, ok } from "@/lib/api-response";
import { requireUser } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { stagingChatReplyPriorityEnabled } from "@/services/ai/chatSupervisionPreview";
import { prepareColdLaunchWelcome } from "@/services/chat/coldLaunchWelcomeService";

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser(request);
    if (!stagingChatReplyPriorityEnabled()) return ok({ text: null });

    const body = await request.json().catch(() => null);
    const launchId = body?.launchId;
    const utcOffsetMinutes = body?.utcOffsetMinutes;
    if (typeof launchId !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(launchId) ||
        !Number.isInteger(utcOffsetMinutes) || utcOffsetMinutes < -840 || utcOffsetMinutes > 840) {
      throw new AppError("VALIDATION_ERROR", "启动参数无效", 400);
    }

    const text = await prepareColdLaunchWelcome(user.id, launchId, utcOffsetMinutes);
    return ok({ text });
  } catch (error) {
    return failFromError(error);
  }
}
