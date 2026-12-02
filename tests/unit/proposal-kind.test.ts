import { describe, expect, it } from 'vitest';
import { proposalKind } from '../../src/components/private-trip/proposal/lib';
import { sampleProposalView } from '../../src/content/private-proposal';

describe('proposalKind', () => {
  it('disetujui tetap approved', () => {
    expect(proposalKind(sampleProposalView('disetujui'))).toBe('approved');
  });

  it('permintaan yang sudah jadi booking (proposal tetap approved) menjadi closed', () => {
    const v = sampleProposalView('disetujui');
    v.request.status = 'converted';
    expect(proposalKind(v)).toBe('closed');
  });
});
