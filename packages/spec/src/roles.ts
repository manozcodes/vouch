import { z } from "zod";

/**
 * Specialist reviewers that can run alongside the main verifier, each with one job. Its own
 * module because both the packet and the merge policy need it.
 */
export const ReviewerRole = z.enum(["security", "side-effects", "test-strength"]);
export type ReviewerRole = z.infer<typeof ReviewerRole>;
