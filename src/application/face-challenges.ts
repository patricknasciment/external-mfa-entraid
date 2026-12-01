import { createHash } from "node:crypto";
import type { CameraObservation } from "../camera/protocol.ts";
import { FaceAttempt } from "../domain/face-attempt.ts";
import type { FaceAnalysis } from "../domain/face-attempt.ts";
import { AttemptBudget, ExpiringStore, matches, opaqueId } from "../flows.ts";

export const callbackTtl = 5 * 60_000;

interface ChallengeIdentity {
  subject: string;
  acr: string;
  nonce?: string;
  state?: string;
}

interface Challenge extends ChallengeIdentity {
  csrf: string;
  deadline: number;
  face: FaceAttempt;
  lastFrame?: string;
  lastFrameAt?: number;
}

interface FaceTemplates {
  exists(account: string): boolean;
  verifyOrEnroll(account: string, samples: Float32Array[]): boolean;
}

type Completion =
  | { kind: "forbidden" }
  | { kind: "invalid-action" }
  | { kind: "unavailable" | "cancelled" | "denied"; state?: string }
  | ({ kind: "verified" } & ChallengeIdentity);

export function createFaceChallenges(
  analyzeFace: (frame: Uint8Array) => Promise<FaceAnalysis>,
  faces: FaceTemplates,
  account: string,
) {
  const challenges = new ExpiringStore<Challenge>(challenge => challenge.face.resetSamples());
  const frameBudget = new AttemptBudget(160, 60_000);
  let analyzing = false;

  function authorizedChallenge(id: string | undefined, csrf: unknown) {
    const challenge = challenges.get(id);
    if (challenge && matches(csrf, challenge.csrf)) return challenge;
  }

  return {
    start(identity: ChallengeIdentity, previousId: string | undefined, shortLived: boolean, now = Date.now()) {
      const id = opaqueId();
      const csrf = opaqueId();
      const enrolled = faces.exists(account);
      challenges.delete(previousId);
      challenges.set(id, {
        ...identity, csrf, deadline: now + (shortLived ? 10_000 : 180_000), face: new FaceAttempt(),
      }, now + callbackTtl);
      return { id, csrf, enrolled };
    },

    acceptsFrame(id: string | undefined, csrf: unknown) {
      return Boolean(authorizedChallenge(id, csrf));
    },

    async analyzeFrame(id: string | undefined, csrf: unknown, frame: Uint8Array): Promise<CameraObservation | undefined> {
      try {
        const challenge = authorizedChallenge(id, csrf);
        if (!challenge) return undefined;
        const now = Date.now();
        if (challenge.face.outcome) return { result: "finished" };
        if (now >= challenge.deadline || !frameBudget.take()) {
          challenge.face.outcome = "expired";
          challenge.face.resetSamples();
          return { result: "finished" };
        }
        if (analyzing || now - (challenge.lastFrameAt ?? 0) < 120) return { result: "waiting" };
        const hash = createHash("sha256").update(frame).digest("base64url");
        if (hash === challenge.lastFrame) return { result: "waiting" };
        challenge.lastFrame = hash;
        challenge.lastFrameAt = now;
        analyzing = true;
        try {
          const observation = await analyzeFace(frame);
          if (challenges.get(id) !== challenge || Date.now() >= challenge.deadline || challenge.face.outcome) {
            if (observation.result === "live") observation.embedding.fill(0);
            challenge.face.outcome ??= "expired";
            challenge.face.resetSamples();
            return { result: "finished" };
          }
          const result = challenge.face.observe(observation, samples => faces.verifyOrEnroll(account, samples));
          return { result, faceBounds: observation.faceBounds };
        } catch {
          challenge.face.outcome = "expired";
          challenge.face.resetSamples();
          return { result: "finished" };
        } finally {
          analyzing = false;
        }
      } finally {
        frame.fill(0);
      }
    },

    complete(id: string | undefined, csrf: unknown, action: unknown): Completion {
      const challenge = authorizedChallenge(id, csrf);
      if (!challenge) return { kind: "forbidden" };
      if (action !== "complete" && action !== "cancel") return { kind: "invalid-action" };
      challenges.delete(id);
      const { subject, acr, nonce, state } = challenge;
      if (Date.now() >= challenge.deadline || challenge.face.outcome === "expired") return { kind: "unavailable", state };
      if (action === "cancel") return { kind: "cancelled", state };
      if (challenge.face.outcome !== "verified") return { kind: "denied", state };
      return { kind: "verified", subject, acr, nonce, state };
    },

    sweep() {
      challenges.sweep();
    },
  };
}
