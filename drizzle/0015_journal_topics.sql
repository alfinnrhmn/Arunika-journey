-- Custom SQL migration file, put your code below! --
-- Topik Jurnal bawaan (filter halaman /journal). Slug tetap; nama dan urutan bisa diubah nanti lewat CMS.
INSERT INTO "topics" ("id", "slug", "name", "position", "show_in_filter") VALUES
  (gen_random_uuid(), 'open-trip', 'Open Trip', 1, true),
  (gen_random_uuid(), 'private-trip', 'Private Trip', 2, true),
  (gen_random_uuid(), 'destinasi', 'Destinasi', 3, true),
  (gen_random_uuid(), 'panduan', 'Panduan', 4, true),
  (gen_random_uuid(), 'budaya', 'Budaya', 5, true),
  (gen_random_uuid(), 'kuliner', 'Kuliner', 6, true),
  (gen_random_uuid(), 'alam', 'Alam', 7, true),
  (gen_random_uuid(), 'keluarga', 'Keluarga', 8, true),
  (gen_random_uuid(), 'tips', 'Tips Perjalanan', 9, true),
  (gen_random_uuid(), 'tamu', 'Cerita Tamu', 10, true)
ON CONFLICT ("slug") DO NOTHING;
