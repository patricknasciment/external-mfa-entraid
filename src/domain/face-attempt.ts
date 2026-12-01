import type { FrameAnalysis } from "../camera/protocol.ts";

export type FaceAnalysis = FrameAnalysis & (
  { result: Exclude<FrameAnalysis["result"], "live"> } | { result: "live"; embedding: Float32Array }
);

export class FaceAttempt {
  private samples: Float32Array[] = [];
  private spoofFrames = 0;
  private count = 0;
  outcome: "verified" | "denied" | "expired" | undefined;

  resetSamples() {
    for (const sample of this.samples) sample.fill(0);
    this.samples = [];
  }

  observe(observation: FaceAnalysis, verify: (samples: Float32Array[]) => boolean) {
    this.count += 1;
    if (observation.result === "live") this.samples.push(observation.embedding);
    else this.resetSamples();
    this.spoofFrames = observation.result === "spoof" ? this.spoofFrames + 1 : 0;
    if (this.samples.length === 3) {
      try {
        this.outcome = verify(this.samples) ? "verified" : "denied";
      } finally {
        this.resetSamples();
      }
      return "finished";
    }
    if (this.spoofFrames >= 3 || this.count >= 40) {
      this.outcome = "denied";
      this.resetSamples();
      return "finished";
    }
    return observation.result;
  }
}
