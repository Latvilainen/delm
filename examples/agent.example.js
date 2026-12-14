// delm core — runnable example walkthrough (pure JS, no network).
//
//   node examples/agent.example.js
//
// Seeds an append-only board with an ITEM, claims it with the atomic mkdir
// lock, appends a FACT (+ DONE), runs the board-grounded lens runner with
// trivial stub evaluators, converges the consensus, builds a receipt (prints
// its sha256 content hash), verifies it, and releases the claim.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { appendEntry, readBoard, listEntriesByItem } from '../src/board.js';
import { ClaimStore, CLAIM_STATUS } from '../src/claims.js';
import { runLenses, consensus } from '../src/lenses.js';
import { buildReceipt, verifyReceipt } from '../src/receipts.js';

async function main() {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'delm-example-'));
  try {
    const boardPath = path.join(workDir, 'board.md');
    const claims = new ClaimStore({ dir: path.join(workDir, 'claims'), runId: 'example-run' });

    // 1) seed the board with an ITEM and claim it (atomic mkdir lock + hb)
    await appendEntry(boardPath, 'ITEM', {
      id: 'w0g0',
      subject: 'demo task',
      detail: 'seed board -> claim -> FACT -> lens verdict -> receipt',
    });
    const claim = await claims.claim('w0g0', 'worker:w0g0');
    if (claim.status !== CLAIM_STATUS.CLAIMED) {
      throw new Error(`example claim not won: ${claim.status}`);
    }
    await appendEntry(boardPath, 'CLAIM', { item: 'w0g0', agent: 'worker:w0g0' });

    // 2) append a FACT (heartbeat re-armed on every board append) + DONE
    await claims.heartbeat('w0g0');
    await appendEntry(boardPath, 'FACT', {
      text: 'board and claims walkthrough ran end to end',
      scope: 'examples',
      basis: 'example stub evaluators returned pass verdicts',
      refs: 'examples/agent.example.js, src/board.js',
    });
    await appendEntry(boardPath, 'DONE', {
      item: 'w0g0',
      summary: 'example task complete: board seed, claim, FACT, lens verdicts, receipt',
      refs: 'examples/agent.example.js, src/board.js',
    });
    await claims.heartbeat('w0g0');

    // 3) run the lens battery (injectable, board-grounded, refute-first stubs)
    const boardEntries = await readBoard(boardPath);
    const goal = {
      name: 'demo task',
      taskId: 'w0g0',
      risk: 'implementation',
      goalText: 'example walkthrough',
    };
    const lensEvaluators = {
      tests: () => ({ pass: true, evidence: 'stub tests: example ran clean', note: 'clean' }),
      git: () => ({ pass: true, evidence: 'stub git: example files present', note: 'clean' }),
      skeptic: ({ boardEntries: grounding }) => {
        const kinds = new Set(grounding.map((entry) => entry.kind));
        const pass = kinds.has('FACT') && kinds.has('DONE');
        return {
          pass,
          evidence: `grounded in ${grounding.length} board entries (${[...kinds].join(', ')})`,
          note: pass ? 'clean' : 'board grounding missing',
        };
      },
    };
    const lensResult = await runLenses({ goal, boardEntries, lensEvaluators });
    const consensusResult = consensus(lensResult.verdicts);
    if (!lensResult.passed || !consensusResult.converged) {
      throw new Error('lens consensus did not converge');
    }

    // 4) build + verify the receipt (contentHash + reserved anchor)
    const receipt = buildReceipt({
      runId: 'example-run',
      taskId: 'w0g0',
      goalName: goal.name,
      boardEntries,
      verdicts: lensResult.verdicts,
      consensus: consensusResult,
      issuedAt: '2026-12-14T00:00:00.000Z',
    });
    const verified = verifyReceipt(receipt);
    if (!verified.valid) {
      throw new Error(`receipt verification failed: ${verified.reason}`);
    }

    console.log('delm core example');
    console.log(
      `  board entries: ${boardEntries.length} (${listEntriesByItem(boardEntries, 'w0g0').length} attributed to w0g0)`,
    );
    console.log(`  claim: ${claim.status}`);
    console.log(
      `  lens verdicts: ${lensResult.verdicts.map((v) => `${v.lens}=${v.pass ? 'pass' : 'fail'}`).join(', ')}`,
    );
    console.log(`  consensus: converged=${consensusResult.converged} defects=${consensusResult.defects.length}`);
    console.log(`  receipt contentHash: ${receipt.contentHash}`);
    console.log(`  receipt anchor: ${JSON.stringify(receipt.anchor)}`);
    console.log(`  receipt verified: ${verified.valid}`);

    // 5) release the claim (rm -rf the lock dir)
    await claims.release('w0g0');
    console.log('  claim released');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
