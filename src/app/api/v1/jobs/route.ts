import { authenticateApiRequest } from "@/lib/api-auth";
import { createJob } from "@/lib/jobs/create-job";
import type { FileAttachment } from "@/lib/types";

export async function POST(request: Request) {
  try {
    const user = await authenticateApiRequest(request);
    if (!user) {
      return Response.json({ error: "Unauthorized. Invalid or missing API key." }, { status: 401 });
    }

    if (!user.openRouterKey) {
      return Response.json({ error: "No OpenRouter API key configured for this user." }, { status: 403 });
    }

    const body = await request.json();
    const { strategy_id, challenge, include_reasoning, webhook_url, webhook_secret, file } = body;

    // Build file attachment if present
    const fileAttachment: FileAttachment | undefined =
      file && file.file_data && file.file_name && file.mime_type
        ? { fileData: file.file_data, fileName: file.file_name, mimeType: file.mime_type }
        : undefined;

    const result = await createJob({
      userId: user.id,
      strategyId: strategy_id,
      challenge,
      includeReasoning: !!include_reasoning,
      webhookUrl: webhook_url,
      webhookSecret: webhook_secret,
      file: fileAttachment,
    });

    if (!result.ok) {
      const error = {
        challenge_required: "Challenge text is required",
        strategy_required: "strategy_id is required",
        unknown_strategy: `Unknown strategy: "${strategy_id}"`,
      }[result.reason];
      return Response.json({ error }, { status: 400 });
    }

    return Response.json({ job_id: result.jobId, status: "PENDING" }, { status: 202 });
  } catch (error) {
    console.error("API POST /v1/jobs error:", error);
    return Response.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
