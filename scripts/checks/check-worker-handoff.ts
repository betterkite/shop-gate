import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';

interface Dispatch {
  projectId: string;
  requestId: string;
  missionId: string;
  generationId: string;
}

async function waitForWorkerCandidate(db: PrismaClient, dispatch: Dispatch) {
  const { projectId, requestId, missionId, generationId } = dispatch;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const receipt = await db.agentEvidenceReceipt.findFirst({
      where: {
        mission: { id: missionId, generationId, projectId, requestId },
        sourceRequestId: requestId, receiptType: 'candidate', candidateVersion: 1,
        verdict: 'candidate_complete',
      },
      select: { id: true, subjectHash: true },
    });
    const job = await db.agentGenerationJob.findUniqueOrThrow({
      where: { requestId_projectId: { requestId, projectId } },
      select: { id: true, attemptCount: true, startedAt: true, status: true, errorCode: true },
    });
    if (receipt) {
      assert(job.attemptCount > 0 && job.startedAt, 'Worker has not claimed the queued job');
      assert.match(receipt.subjectHash, /^sha256:[0-9a-f]{64}$/u);
      return { jobId: job.id, receiptId: receipt.id, candidateHash: receipt.subjectHash };
    }
    assert(!['failed', 'cancelled', 'completed'].includes(job.status),
      `Job ended before producing a candidate: ${job.status} ${job.errorCode ?? ''}`);
    await delay(250);
  }
  throw new Error('Worker did not seal the original request candidate within 120 seconds.');
}

export async function checkWorkerHandoff<T extends { id: string }>(
  cases: T[], campaign: string, submit: (item: T) => Promise<Dispatch>,
) {
  assert.equal(cases.length, 30);
  assert.match(campaign, /^handoff-\d+$/u);
  const db = new PrismaClient();
  const results = [];
  try {
    for (const item of cases) {
      const { projectId, requestId, missionId, generationId } = await submit(item);
      const dispatch = { projectId, requestId, missionId, generationId };
      const evidence = await waitForWorkerCandidate(db, dispatch);
      results.push({ caseId: item.id, ...dispatch, ...evidence });
      await writeFile(`tmp/${campaign}-receipts.json`, JSON.stringify(results, null, 2), { mode: 0o600 });
      console.log(`[worker-handoff] ${item.id} candidate receipt verified`);
    }
  } finally {
    await db.$disconnect();
  }
}
