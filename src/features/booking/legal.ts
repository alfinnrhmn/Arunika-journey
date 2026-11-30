import { desc, sql, eq } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import { cancellationPolicies, legalDocuments } from '../../server/db/schema';

/**
 * Versi dokumen legal dan kebijakan batal yang berlaku saat pelanggan menyetujui sesuatu (Open Trip: memulai
 * pembayaran; Private Trip: menyetujui proposal). Disimpan sebagai snapshot di booking supaya perubahan dokumen
 * kelak tidak mengubah apa yang pernah disetujui.
 */

/** Versi terbit terbaru tiap dokumen legal; 1 bila belum ada yang terbit (dokumen masih draf di dev). */
export async function currentLegalVersions(tx: Executor) {
  const rows = await tx
    .select({ type: legalDocuments.type, version: sql<number>`max(${legalDocuments.version})` })
    .from(legalDocuments)
    .where(eq(legalDocuments.status, 'published'))
    .groupBy(legalDocuments.type);
  const v = new Map(rows.map((r) => [r.type, Number(r.version)]));
  return {
    terms: v.get('terms') ?? 1,
    privacy: v.get('privacy') ?? 1,
    refund: v.get('refund') ?? 1,
  };
}

/** Kebijakan batal versi tertinggi; null bila belum ada baris (klien belum menetapkan tingkatannya). */
export async function latestCancellationPolicyId(tx: Executor): Promise<string | null> {
  const [policy] = await tx
    .select({ id: cancellationPolicies.id })
    .from(cancellationPolicies)
    .orderBy(desc(cancellationPolicies.version))
    .limit(1);
  return policy?.id ?? null;
}
