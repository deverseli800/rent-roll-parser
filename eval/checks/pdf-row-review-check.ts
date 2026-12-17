/** Exercise both PDF paths and the actual structured client without a network call. */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { parseRentRoll } from '../../src/lib/parsers';
import { getClient, MODELS } from '../../src/lib/parsers/aiClient';

const ids = ['R-101', 'R-102'];
const rows = ids.map((unitNumber, i) => ({
  building: null, unitNumber, bedrooms: i + 1, monthlyRent: 760 + i, page: i + 1,
}));
const units = rows.map(({ unitNumber, monthlyRent }, i) => ({
  unitNumber, monthlyRent, status: 'occupied', category: 'residential', includeInUnitCount: true,
  unitType: (i + 1) + 'BR', unitSqft: 630, tenantName: 'Synthetic tenant', charges: [], sourceColumns: [],
}));
const preview = {
  propertyName: null, statedTotalUnits: 2, units: [],
  statedSummary: { totalMonthlyRent: 1521, totalMarketRent: -1, totalSqft: 1260,
    occupancyRate: 100, occupiedUnits: 2, vacantUnits: 0 },
};
const wrong = { ...rows[0], bedrooms: 3 };
const requests: string[] = [];
const responses: unknown[] = [];

async function main() {
  process.env.ANTHROPIC_API_KEY = 'offline-fixture';
  mock.method(getClient().messages, 'stream', (body: {
    model: string; messages: { content: { text?: string }[] }[];
  }) => {
    const blocks = body.messages[0].content;
    requests.push(blocks[blocks.length - 1].text!);
    const data = responses.shift();
    return {
      on() {},
      async finalMessage() {
        if (!data) throw new Error('Unexpected request');
        return {
          model: body.model, usage: { input_tokens: 100, output_tokens: 30 },
          stop_reason: data === 'truncated' ? 'max_tokens' : 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(data) }],
        };
      },
    };
  });

  const pdf = await PDFDocument.create();
  pdf.addPage();
  const singlePage = Buffer.from(await pdf.save());
  pdf.addPage();
  const twoPages = Buffer.from(await pdf.save());
  const file = 'example.pdf';
  const opts = { verifyPdfRows: true };
  responses.push(preview, { ...preview, units });
  const basic = await parseRentRoll(singlePage, file);
  assert.equal(requests.length, 2);
  assert.ok(!('pdfRowReview' in basic));

  responses.push(preview, { ...preview, units }, { rows });
  const clean = await parseRentRoll(singlePage, file, undefined, opts);
  assert.equal(clean.pdfRowReview?.status, 'matched');
  assert.equal(requests.length, 5);
  assert.ok(!requests[4].includes(ids[0]));

  // The review runs once over the complete document after both page workers.
  responses.push(preview, ...units.map(unit => ({ ...preview, units: [unit] })),
    { rows: [wrong, rows[1]] }, { rows: [rows[0]] });
  const disputed = await parseRentRoll(twoPages, file, undefined, opts);
  assert.equal(requests.length, 10);
  assert.equal(disputed.pdfRowReview?.status, 'review');
  assert.deepEqual(disputed.pdfRowReview.findings.map(f => f.recheck), [[rows[0]]]);
  assert.equal(disputed.units[0].bedrooms, 1);
  assert.equal(disputed.modelUsed, MODELS.fast);
  assert.equal(disputed.inputTokens, 500);
  assert.equal(disputed.outputTokens, 150);
  assert.ok(disputed.costUSD! > clean.costUSD!);
  assert.ok(requests[9].includes(ids[0]));
  assert.doesNotMatch(requests[9], /R-102|Synthetic tenant|760|1BR/);

  responses.push(preview, { ...preview, units }, { rows: [wrong, rows[1]] }, 'truncated');
  const partial = await parseRentRoll(singlePage, file, undefined, opts);
  assert.equal(partial.pdfRowReview?.recheckFailed, true);
  assert.deepEqual(partial.pdfRowReview.findings[0].observed, [wrong]);
  assert.equal(partial.inputTokens, 400);
  assert.deepEqual(partial.units, basic.units);

  responses.push(preview, { ...preview, units }, { rows: [{}] });
  const failed = await parseRentRoll(singlePage, file, undefined, opts);
  assert.equal(failed.pdfRowReview?.status, 'unavailable');
  assert.deepEqual(failed.units, basic.units);
  assert.equal(requests.length, 17);
  console.log('PDF review checks passed.');
}

main().finally(() => mock.restoreAll()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
