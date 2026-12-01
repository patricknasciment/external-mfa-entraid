import assert from "node:assert/strict";
import test from "node:test";
import { createFaceChallenges } from "../src/application/face-challenges.ts";
import type { FaceAnalysis } from "../src/domain/face-attempt.ts";

test("cancelar durante a inferência descarta o quadro e impede o reaproveitamento do desafio", async () => {
  const pending = Promise.withResolvers<FaceAnalysis>();
  const service = createFaceChallenges(() => pending.promise, {
    exists: () => true,
    verifyOrEnroll: () => assert.fail("Um desafio cancelado não pode gravar uma referência facial"),
  }, "conta");
  const challenge = service.start({ subject: "usuário", acr: "inherence", state: "estado" }, undefined, false);
  const frame = new Uint8Array([10, 20, 30, 255]);
  const analysis = service.analyzeFrame(challenge.id, challenge.csrf, frame);

  assert.deepEqual(service.complete(challenge.id, challenge.csrf, "cancel"), { kind: "cancelled", state: "estado" });
  const embedding = new Float32Array([1, 0]);
  pending.resolve({ result: "live", embedding });

  assert.deepEqual(await analysis, { result: "finished" });
  assert.deepEqual(frame, new Uint8Array(frame.length));
  assert.deepEqual(embedding, new Float32Array(embedding.length));
  assert.deepEqual(service.complete(challenge.id, challenge.csrf, "complete"), { kind: "forbidden" });
});
