import { reportReviewNodeId } from "../mcp/review.ts";
import type { ToolContext } from "../mcp/server.ts";
import { primaryRepoState } from "../toolState.ts";
import { log } from "./cli.ts";
import { patchWorkflowRunFields } from "./patchWorkflowRunFields.ts";

/**
 * post-agent review lifecycle: runs after the agent exits (success or timeout).
 *
 * normally the agent handles new commits inline: create_pull_request_review
 * detects HEAD movement and tells the agent to pull and review the delta.
 * when it couldn't (timeout, error, etc), the server holds the push and reviews
 * it once this reports the review done, with the commit it covered.
 */
export async function postReviewCleanup(ctx: ToolContext): Promise<void> {
  const review = ctx.toolState.review;
  if (!review) {
    // a re-review that submitted nothing has no node id to mark it "done", so the push
    // dedup would hold every commit pushed after its checkout: flag it instead.
    const primary = primaryRepoState(ctx.toolState);
    if (ctx.toolState.selectedMode === "IncrementalReview" && primary.checkoutSha) {
      await patchWorkflowRunFields(ctx, {
        reviewSkipped: true,
        reviewedCommitSha: primary.checkoutSha,
        reviewedBaseSha: primary.baseSha,
        followUp: true,
      });
    }
    return;
  }
  delete ctx.toolState.review;

  // mark review as submitted — unlocks webhook dedup for new pushes
  await reportReviewNodeId(ctx, review).catch((error) => {
    log.debug(`reportReviewNodeId failed: ${error}`);
  });
}
