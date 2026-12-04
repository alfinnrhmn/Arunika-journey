import { desc } from 'drizzle-orm';
import type { Executor } from '../../server/db/codes';
import { cancellationPolicies } from '../../server/db/schema';

/**
 * Versi dokumen legal dan kebijakan batal yang berlaku saat pelanggan menyetujui sesuatu (Open Trip: memulai
 * pembayaran; Private Trip: menyetujui proposal). Disimpan sebagai snapshot di booking supaya perubahan dokumen
 * kelak tidak mengubah apa yang pernah disetujui.
 */

/** Versi yang berlaku sekarang tiap dokumen legal (lihat features/legal); 1 bila belum ada catatan. */
export { currentLegalVersions } from '../legal';

/** Kebijakan batal versi tertinggi; null bila belum ada baris (klien belum menetapkan tingkatannya). */
export async function latestCancellationPolicyId(tx: Executor): Promise<string | null> {
  const [policy] = await tx
    .select({ id: cancellationPolicies.id })
    .from(cancellationPolicies)
    .orderBy(desc(cancellationPolicies.version))
    .limit(1);
  return policy?.id ?? null;
}
