# Báo cáo Thực nghiệm `SPIKE-03B`: Đo Lường & Lựa Chọn Công Cụ Tìm Kiếm Trên 50.000 Tài Liệu Tiếng Việt

- **Mã Spike:** `SPIKE-03B` (kiểm chứng `RSK-015`, `RSK-021` và đối chứng `ADR-0003` / `ADR-0010`)
- **Ngày chạy:** `2026-12-02`
- **Trạng thái thực thi:** **ĐÃ CHẠY THẬT** (`3` vòng lặp đầy đủ × `50.000` tài liệu × `100 / 300 / 500` phạm vi quyền + bộ đánh giá chất lượng `56` truy vấn tiếng Việt; **chưa viết bất kỳ dòng code sản phẩm GĐ5 nào** trong `apps/` hay `packages/`).
- **Mã nguồn & dữ liệu gốc kiểm chứng:**
  - Tiêu chí khoá trước khi chạy: [criteria-spike-03b.json](../../spikes/spike-03-search-acl/criteria-spike-03b.json) (`SHA-256: fb1fcfdb93cce16a9b33b0d9df1836af24fa46f225d18ccd0832ab0f3b55fbda`)
  - Bộ `56` truy vấn tiếng Việt có đáp án mong đợi: [queries-vn-56.ts](../../spikes/spike-03-search-acl/queries-vn-56.ts)
  - Lược đồ PostgreSQL `FORCE RLS` + GIN: [schema-03b.sql](../../spikes/spike-03-search-acl/schema-03b.sql)
  - Kịch bản chạy thực nghiệm: [run-spike-03b.ts](../../spikes/spike-03-search-acl/run-spike-03b.ts)
  - Kết quả JSON thô xuất trực tiếp: [results-spike-03b.json](../../spikes/spike-03-search-acl/results-spike-03b.json)

---

## 1. Tiêu chí Đánh giá Khoá Cứng Trước Khi Chạy (Pre-Registered Criteria)

Bộ tiêu chí dưới đây được ghi vào [criteria-spike-03b.json](../../spikes/spike-03-search-acl/criteria-spike-03b.json) (`SHA-256: fb1fcfdb93cce16a9b33b0d9df1836af24fa46f225d18ccd0832ab0f3b55fbda`) **trước khi khởi chạy container** và giữ nguyên không sửa đổi trong suốt quá trình đo:

1. **Quy mô Corpus:** Đúng **`50.000` tài liệu tiếng Việt** (`34.000` tin nhắn chat `MESSAGE`, `10.000` trang wiki `WIKI_PAGE`, `6.000` tài liệu cộng tác `DOC`), chia thành `45.000` tài liệu ở Workspace chính (`WS_1`) và `5.000` tài liệu ở Workspace thứ hai (`WS_2`) để kiểm chứng đồng thời cô lập đa tenant. Kèm `12` tài liệu bẫy (`TRAP_DOCS`) chứa nguyên văn nội dung truy vấn nhưng nằm ở kênh/space bí mật hoặc `WS_2`.
2. **Phạm vi quyền người dùng (ACL Scopes):** Ba người dùng thử nghiệm thuộc chính xác **`100`**, **`300`**, và **`500`** phạm vi quyền (dùng UUID 36 ký tự thật cho `ch:<uuid>`, `sp:<uuid>`, `doc:<uuid>` cộng token mức workspace để kích thước chuỗi filter phản ánh đúng thực tế production).
3. **Ngưỡng đạt của Meilisearch với bộ lọc `acl_tokens`:**
   - **`p95 < 100 ms`**
   - **`p99 < 200 ms`**
   - **`0` lỗi phân tích bộ lọc (filter parser error) / lỗi giới hạn độ dài truy vấn**
   - *Ngưỡng cảnh báo sát trần (Borderline guardrail):* nếu `p95 >= 85 ms` hoặc `p99 >= 170 ms` thì coi là sát ngưỡng, dừng và trình đầy đủ lựa chọn cho người phụ trách dự án quyết định.
4. **Đối chiếu công bằng trên cùng Corpus & cùng User:**
   - **Meilisearch `v1.12.8`** (đo tách bạch cả hai mức: **(a) `MeiliOnly`** — truy vấn Meilisearch kèm filter `acl_tokens IN [...]` + highlight `<mark>`, và **(b) `MeiliHybridE2E`** — trọn vòng `withTenantRls` đọc quyền từ PostgreSQL + Meilisearch `limit: 60` + `withTenantRls` `postCheckDocs` trên PostgreSQL).
   - **PostgreSQL 16 Full-Text Search** kết nối bằng role `spike_app_rls` (`NOSUPERUSER NOBYPASSRLS`) dưới **`ENABLE + FORCE ROW LEVEL SECURITY`** và kiểm tra ACL SQL thật (`EXISTS` trên `channel_members`, `wiki_space_grants`, `doc_grants`), đo cả hai chế độ: **(c) `PG-FTS`** (`GIN tsvector` + `unaccent`/`vn_fold` + `ts_rank_cd` + `phraseto_tsquery` + `ts_headline`) và **(d) `PG-Hybrid`** (`tsvector` ưu tiên trước, chỉ fallback sang `GIN pg_trgm` `word_similarity` khi có lỗi gõ phím làm `tsvector` trả `0` kết quả).
5. **Số vòng lặp & Bộ kiểm định tiếng Việt:** Chạy lặp **`3` vòng độc lập** (`120` truy vấn / mức quyền / vòng = `360` truy vấn / mức quyền = `1.080` truy vấn mỗi chế độ); bộ đánh giá chất lượng độc lập gồm **`56` truy vấn có đáp án mong đợi** (`14` không dấu, `14` chữ `đ/Đ`, `14` sai chính tả nhẹ 1–2 ký tự, `14` từ ghép tiếng Việt; tiêu chí Pass: tài liệu đích nằm trong **Top-5** kết quả hợp lệ và **`0`** tài liệu bẫy bị lọt).

---

## 2. Cấu hình Môi trường Đo & Lệnh Đã Chạy

- **Máy chủ vật lý:** macOS `darwin 24.6.0 (x64)`, CPU `Intel(R) Core(TM) i9-9880H @ 2.30GHz` (`16` logical cores), RAM vật lý `16 GiB` (Docker Desktop cấp `7,749 GiB` RAM cho Linux VM), Node.js `v24.16.0`, Docker Engine `29.8.0`.
- **Phiên bản dịch vụ cô lập:**
  - `getmeili/meilisearch:v1.12` -> thực tế `v1.12.8`
  - `postgres:16-alpine` (bật `unaccent`, `pg_trgm`, `ENABLE + FORCE ROW LEVEL SECURITY` trên cả 7 bảng). *(Lưu ý trung thực: câu lệnh `SHOW server_version` trả cột tên `server_version` thay vì `version` nên trường `postgresVersion` trong file JSON ghi `"unknown"` trên image `postgres:16-alpine`.)*
- **Lệnh thực thi:**

```bash
pnpm --dir spikes/spike-03-search-acl run:03b
```

- **Đầu ra chính trên terminal:**

```text
[SPIKE-03B] Locked criteria SHA-256: fb1fcfdb93cce16a9b33b0d9df1836af24fa46f225d18ccd0832ab0f3b55fbda
[Round 1] Index 50k: Meili=5419.87ms, PG=10033.96ms | RAM: Meili=256MiB, PG=141.4MiB
[Round 1] 500-scope p95: MeiliOnly=10.03ms, MeiliHybridE2E=71.57ms, PG-FTS=89.68ms, PG-Hybrid=2782.36ms
[Round 2] Index 50k: Meili=6774.98ms, PG=10626.03ms | RAM: Meili=281.4MiB, PG=144.9MiB
[Round 2] 500-scope p95: MeiliOnly=11.87ms, MeiliHybridE2E=76.83ms, PG-FTS=121.41ms, PG-Hybrid=2772.23ms
[Round 3] Index 50k: Meili=5575.97ms, PG=11059.73ms | RAM: Meili=309.1MiB, PG=145.7MiB
[Round 3] 500-scope p95: MeiliOnly=13.69ms, MeiliHybridE2E=89.57ms, PG-FTS=147.76ms, PG-Hybrid=2755.69ms
{
  "p95ThresholdMs": 100,
  "p99ThresholdMs": 200,
  "meiliWorstP95IncludingHybridPostCheckMs": 80.08,
  "meiliWorstP99IncludingHybridPostCheckMs": 93.63,
  "totalFilterOrQueryLengthErrors": 0,
  "passesPreCommittedThresholds": true
}
[Quality meili_folded] ALL=56/56 (Top1=56) | unaccented=14/14 | d_stroke=14/14 | typo=14/14 | compound=14/14 | leaks=0
[Quality meili_raw] ALL=56/56 (Top1=56) | unaccented=14/14 | d_stroke=14/14 | typo=14/14 | compound=14/14 | leaks=0
[Quality pg_fts_builtin_unaccent] ALL=42/56 (Top1=42) | unaccented=14/14 | d_stroke=14/14 | typo=0/14 | compound=14/14 | leaks=0
[Quality pg_fts_vn_fold] ALL=42/56 (Top1=42) | unaccented=14/14 | d_stroke=14/14 | typo=0/14 | compound=14/14 | leaks=0
[Quality pg_hybrid_fts_trgm] ALL=56/56 (Top1=56) | unaccented=14/14 | d_stroke=14/14 | typo=14/14 | compound=14/14 | leaks=0
```

---

## 3. Kết Quả Đo Hiệu Năng Truy Vấn, Tài Nguyên & Đồng Bộ (3 Vòng Lặp)

### 3.1 Độ trễ Truy vấn theo Phạm vi Quyền (`100 / 300 / 500` ACL Scopes — Gộp `360` truy vấn/mốc)

Kích thước chuỗi biểu thức `filter` gửi qua JSON body `POST /indexes/.../search` của Meilisearch:
- **`100` scopes:** `4.461 B` (`~4,36 KiB`) — **`0` lỗi parser/query-length**
- **`300` scopes:** `13.094 B` (`~12,79 KiB`) — **`0` lỗi parser/query-length**
- **`500` scopes:** `21.724 B` (`~21,21 KiB`) — **`0` lỗi parser/query-length**

| Chế độ Thực thi | Mốc Quyền | `p50` (ms) | `p95` gộp 3 vòng (ms) | `p95` từng vòng `R1 / R2 / R3` (ms) | `p99` gộp 3 vòng (ms) | `max` (ms) | Đánh giá so với ngưỡng (`p95 < 100`, `p99 < 200`) |
|---|---:|---:|---:|---:|---:|---:|---|
| **`MeiliOnly`** *(Meilisearch + filter `acl_tokens` + highlight)* | `100` | `6,77` | **`9,17`** | `10,00 / 8,57 / 9,03` | **`11,88`** | `18,20` | **ĐẠT DƯ RỘNG** (`~10×` dưới trần) |
| **`MeiliOnly`** | `300` | `7,19` | **`11,38`** | `9,17 / 9,14 / 13,49` | **`15,07`** | `24,86` | **ĐẠT DƯ RỘNG** |
| **`MeiliOnly`** | `500` | `7,85` | **`11,86`** | `10,03 / 11,87 / 13,69` | **`18,27`** | `108,32` | **ĐẠT DƯ RỘNG** |
| **`MeiliHybridE2E`** *(PG RLS lấy scopes + Meili `limit=60` + PG RLS `postCheck`)* | `100` | `65,11` | **`72,63`** | `74,87 / 69,95 / 72,63` | **`89,50`** | `109,68` | **ĐẠT** (`~58 ms` nằm ở 2 vòng PG RLS) |
| **`MeiliHybridE2E`** | `300` | `65,95` | **`80,08`** | `69,57 / 70,76 / 85,18` | **`86,98`** | `106,38` | **ĐẠT** *(lưu ý Vòng 3 chạm `85,18 ms`)* |
| **`MeiliHybridE2E`** | `500` | `67,00` | **`78,64`** | `71,57 / 76,83 / 89,57` | **`93,63`** | `101,46` | **ĐẠT** *(lưu ý Vòng 3 chạm `89,57 ms`)* |
| **`PG-FTS`** *(`GIN tsvector` + `unaccent`/`vn_fold` + `FORCE RLS` + SQL ACL)* | `100` | `72,09` | **`99,65`** | `110,55 / 88,14 / 103,08` | `158,17` | `185,73` | Sát/vượt ngưỡng `p95` ở R1 & R3, **0% chịu lỗi gõ** |
| **`PG-FTS`** | `300` | `72,35` | **`140,01`** | `85,23 / 85,41 / 165,08` | `170,06` | `203,02` | **KHÔNG ĐẠT `p95 < 100 ms`** |
| **`PG-FTS`** | `500` | `71,28` | **`134,83`** | `89,68 / 121,41 / 147,76` | `166,97` | `283,75` | **KHÔNG ĐẠT `p95 < 100 ms`** |
| **`PG-Hybrid`** *(`tsvector` trước -> fallback `GIN pg_trgm` khi lỗi gõ)* | `100` | `75,37` | **`2.808,28`** | `2.812,36 / 2.803,41 / 2.777,47` | `2.991,60` | `3.146,24` | **VƯỢT NGƯỠNG `28×`** |
| **`PG-Hybrid`** | `300` | `76,20` | **`2.843,72`** | `2.757,95 / 2.773,32 / 3.070,68` | `3.334,16` | `4.284,23` | **VƯỢT NGƯỠNG `28×`** |
| **`PG-Hybrid`** | `500` | `74,75` | **`2.772,23`** | `2.782,36 / 2.772,23 / 2.755,69` | `2.936,15` | `3.184,37` | **VƯỢT NGƯỠNG `27×`** |

> [!NOTE]
> **Ghi nhận trung thực về ba phát hiện kỹ thuật & hiện tượng trôi môi trường trong lúc đo:**
> 1. **Làm rõ ý nghĩa `"passesPreCommittedThresholds": true` so với ngưỡng sát trần ở Vòng 3:** Cờ `passesPreCommittedThresholds: true` trong [results-spike-03b.json](../../spikes/spike-03-search-acl/results-spike-03b.json) được tính trên **tập mẫu gộp cả 3 vòng lặp (`360` truy vấn/mốc)**, nơi `MeiliHybridE2E` đạt `p95 = 72,63 / 80,08 / 78,64 ms` (`< 85 ms`). Tuy nhiên, nếu xét **từng vòng độc lập**, ở **Vòng 3** `MeiliHybridE2E` đã chạm **`85,18 ms`** (mốc `300` scopes) và **`89,57 ms`** (mốc `500` scopes) — tức **đã chạm/vượt ngưỡng cảnh báo sát trần `>= 85 ms`** đã đăng ký trước. Trong đó bản thân `MeiliOnly` chỉ chiếm `13,49–13,69 ms`, còn `~72–76 ms` nằm ở 2 giao dịch PostgreSQL `FORCE RLS` tuần tự đi qua cổng port-forward của Docker Desktop macOS (sẽ được gộp SQL và đo lại trực tiếp bên trong mạng nội bộ Docker Compose ở GĐ5).
> 2. **Hiện tượng độ trễ tăng dần qua các vòng (`Round 1 → Round 2 → Round 3`) ở MỌI động cơ:** Số liệu thô cho thấy xu hướng trôi tăng rõ rệt từ Vòng 1 sang Vòng 3 trên tất cả các chế độ:
>    - `MeiliOnly` (`500` scopes `p95`): `10,03 ms` → `11,87 ms` → `13,69 ms`
>    - `MeiliHybridE2E` (`500` scopes `p95`): `71,57 ms` → `76,83 ms` → `89,57 ms`
>    - `PG-FTS` (`500` scopes `p95`): `89,68 ms` → `121,41 ms` → `147,76 ms`
>    - `PG-Hybrid` (`300` scopes `p95`): `2.757,95 ms` → `2.773,32 ms` → `3.070,68 ms`
>    - *Nguyên nhân khả dĩ (Environmental Drift):* (a) **Giảm xung nhịp do nhiệt (CPU thermal throttling)** trên vi xử lý laptop `Intel Core i9-9880H` khi chạy tải liên tục gần 15 phút; (b) **Phình vùng nhớ ánh xạ tệp (LMDB mmap)** của container Meilisearch qua các lần xoá/tạo index (`256,0 MiB` → `281,4 MiB` → `309,1 MiB`); (c) **Áp lực I/O nền & autovacuum/WAL** trong Linux VM của Docker Desktop sau nhiều chu kỳ `DROP`/`INSERT 50.000` bản ghi và tạo lại 2 chỉ mục GIN liên tiếp.
> 3. **Vì sao `PG-Hybrid` vọt lên `~2,8 giây` ở `p95`:** Khi thử nghiệm truy vấn gộp một câu `tsv_vn @@ ... OR d.folded_text %> vn_fold($q)` (`word_similarity_threshold = 0.48`), chỉ riêng Vòng 1 đã chạy quá `6 phút` chưa xong vì các cụm từ tiếng Việt nhiều âm tiết sinh ra các trigram phổ biến (`" c"`, `" t"`, `"nh"`, `"ng"`), khiến `GIN pg_trgm` trả về bitmap hàng chục nghìn dòng phải kiểm tra lại (`recheck`) bằng `word_similarity` tốn CPU. Ngay cả sau khi tối ưu sang mô hình 2 bước (chỉ gọi `pg_trgm` với ngưỡng `0.56` khi `tsvector` trả `0` kết quả — tức `25%` truy vấn có lỗi gõ), `p95` vẫn ở mức **`2.772–2.843 ms`**.

### 3.2 Thời gian Index Ban đầu (`50.000` tài liệu), RAM, Dung lượng Đĩa & Độ trễ Cập nhật

| Chỉ số Đo | Vòng 1 | Vòng 2 | Vòng 3 | Trung bình / Nhận xét |
|---|---:|---:|---:|---|
| **Meilisearch — Index ban đầu `50.000` docs** *(tạo index + settings + nạp `10×5k` + `waitForTask`)* | `5.419,87 ms` | `6.774,98 ms` | `5.575,97 ms` | **`5,92 s`** (`~8.440 docs/s`) |
| **PostgreSQL — Tổng thời gian sẵn sàng `50.000` docs** *(INSERT `~5,21s` + `GIN tsv` `~1,43s` + `GIN trgm` `~3,01s` + `ANALYZE`)* | `10.033,96 ms` | `10.626,03 ms` | `11.059,73 ms` | **`10,57 s`** |
| **RAM Container khi rỗi (Idle)** | PG: `24,27 MiB` · Meili: `65,64 MiB` | — | — | Đo bằng `docker stats --no-stream` |
| **RAM Container sau index `50k` & chạy tải** | PG: `141,4 MiB` · Meili: **`256,0 MiB`** | PG: `144,9 MiB` · Meili: **`281,4 MiB`** | PG: `145,7 MiB` · Meili: **`309,1 MiB`** | Meilisearch dùng `~256–309 MiB` RAM (khớp ước tính `150–350 MiB`) |
| **Dung lượng Lưu trữ Đĩa (`50.000` docs)** | PG: `65,10 MiB` heap + `27,99 MiB` index (`tsv` `10,23` + `trgm` `12,28`) | Meili LMDB: `164,01 MiB` | Meili LMDB: `164,02 MiB` | Index Meilisearch tách rời (`~164–170 MiB`) |
| **Độ trễ Cập nhật 1 tài liệu tới khi tìm thấy (`20` mẫu/vòng)** | Meili: `p50=178,85ms`, `p95=206,51ms` · PG: `p50=89,47ms`, `p95=128,79ms` | Meili: `p50=175,89ms`, `p95=301,02ms` · PG: `p50=98,71ms`, `p95=137,56ms` | Meili: `p50=150,54ms`, `p95=157,20ms` · PG: `p50=80,02ms`, `p95=90,24ms` | PG có độ trễ bất đồng bộ `0 ms` ngay khi commit; Meilisearch mất `~150–300 ms` xử lý task (+ chu kỳ Outbox Relay trong thực tế) |

---

## 4. Đánh Giá Độc Lập Chất Lượng Tiếng Việt (`56` Truy Vấn × `4` Nhóm), Vận Hành & Rủi Ro Rò Rỉ Quyền

### 4.1 Kết quả Pass/Fail từng nhóm trên `56` Truy vấn Tiếng Việt (Tiêu chí Pass: Đích nằm trong `Top-5` & `0` lọt `TRAP_DOCS`)

| Cấu hình Động cơ | Nhóm 1: Không dấu (`14`) | Nhóm 2: Chữ `đ/Đ` (`14`) | Nhóm 3: Sai chính tả nhẹ (`14`) | Nhóm 4: Từ ghép (`14`) | Tổng Pass (`Top-5`) | Tỷ lệ `Top-1` | Rò rỉ `TRAP_DOCS` (`12` bẫy) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`meili_folded`** *(có trường `*_folded` `đ→d` + bỏ dấu)* | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`56 / 56` (100%)** | `56 / 56` | **`0`** |
| **`meili_raw`** *(chỉ index `title`, `content` gốc)* | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`56 / 56` (100%)** | `56 / 56` | **`0`** |
| **`pg_fts_builtin_unaccent`** *(`tsvector` + `unaccent()` mặc định)* | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`0 / 14`** (**0% — FAIL**) | **`14 / 14`** (100%) | **`42 / 56` (75%)** | `42 / 56` | **`0`** |
| **`pg_fts_vn_fold`** *(`tsvector` + `vn_fold` + `phraseto_tsquery`)* | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`0 / 14`** (**0% — FAIL**) | **`14 / 14`** (100%) | **`42 / 56` (75%)** | `42 / 56` | **`0`** |
| **`pg_hybrid_fts_trgm`** *(`tsvector` + fallback `pg_trgm`)* | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`14 / 14`** (100%) | **`56 / 56` (100%)** | `56 / 56` | **`0`** |

- **Phân tích chi tiết chất lượng tiếng Việt:**
  1. **Nhóm `sai chính tả nhẹ` (`T01..T14`):** `PG-FTS` thuần thất bại hoàn toàn **`0/14`** (trả `0` kết quả cho mọi lỗi đảo/dư 1 ký tự như `"kich ban trien khia khong gian doan"`, `"ma tran phan queyn thanh vien"`, `"duy tri ket noi websokcet on dinh"`, `"gioi han toc do truy vna"` vì `websearch_to_tsquery` nối `AND` toàn bộ các âm tiết). Muốn cứu 14 câu này trên PostgreSQL bắt buộc bật `pg_trgm`, nhưng cái giá phải trả là `p95` vọt lên **`~2,8 giây`**. Ngược lại, **Meilisearch đạt `14/14` (`Top-1 = 14/14`) ở tốc độ `p95 ~ 10–12 ms`**.
  2. **Nhóm chữ `đ/Đ` (`D01..D14`):** Cả `postgres:16-alpine` (`unaccent.rules` bản mới đã ánh xạ `Đ/đ -> D/d`) lẫn bộ tách từ `charabia` của Meilisearch `1.12.8` đều vượt qua `14/14`. Tuy nhiên, trong Node.js chuẩn Unicode `"đ".normalize("NFD")` **không** tách `đ` thành `d`, nên việc giữ hàm `foldVietnamese` (`replace(/đ/g, 'd')` + NFD) ở tầng ứng dụng/index vẫn rất đáng giá để khoá hành vi bất biến, không phụ thuộc thay đổi bộ từ điển ngầm khi nâng cấp phiên bản engine.
  3. **Nhóm `từ ghép` (`C01..C14`):** Dù `50.000` tài liệu nhiễu rải dày đặc các âm tiết rời (`"cơ sở"`, `"dữ liệu"`, `"kiểm soát"`, `"truy cập"`, `"sự kiện"`, `"môi trường"`), tiêu chí xếp hạng `proximity` mặc định của Meilisearch (và `phraseto_tsquery` cộng điểm ở PG) đều đưa đúng tài liệu chứa từ ghép hoàn chỉnh lên `Top-1` (`14/14`).

### 4.1b Giới hạn Phương pháp luận của Bộ Truy vấn & Cách Triển khai PostgreSQL

Để tránh diễn giải quá mức kết quả `56/56` ở trên, cần ghi rõ hai giới hạn khách quan:
1. **Giới hạn cùng nguồn sinh (Co-authored Corpus Bias):** `56` câu truy vấn trong `queries-vn-56.ts` được thiết kế song song với tập tài liệu đích mẫu, dùng câu chữ chuẩn mực và các lỗi gõ rơi vào âm tiết dài (`>= 5` ký tự như `"websokcet"`, `"ngoung"`, `"queyn"`). Trong thực tế sử dụng chat/wiki nội bộ, người dùng thường gõ từ viết tắt (`"ko"`, `"dc"`), lỗi gõ trên âm tiết tiếng Việt ngắn `3–4` ký tự (nơi ngưỡng mặc định `minWordSizeForTypos.oneTypo = 5` của Meilisearch sẽ **không** tự sửa lỗi fuzzy), hoặc lỗi bộ gõ Telex (`"looxi"`). Do đó, trong bộ kiểm thử sản phẩm GĐ5 đã bổ sung thêm **`24` truy vấn tiếng Việt độc lập ngoài corpus mẫu** ([search-vn-corpus.ts](../../packages/shared/src/search-vn-corpus.ts)) để đo và báo cáo trung thực cả các trường hợp thất bại.
2. **Kết quả PostgreSQL phản ánh cách triển khai cụ thể này, chưa phải giới hạn tuyệt đối của PostgreSQL:** Trong spike này, PostgreSQL được cấu hình bằng các công cụ sẵn có của image chuẩn `postgres:16-alpine` (`to_tsvector('simple', vn_fold(...))` kết hợp `websearch_to_tsquery` nối `AND` và fallback `pg_trgm` `word_similarity` trên toàn văn bản). Nếu đầu tư kỹ thuật sâu hơn trên PostgreSQL — ví dụ tách từ tiếng Việt trước khi index, tách bảng từ vựng riêng để chạy `similarity()` trên từng từ đơn thay vì `word_similarity()` trên cả đoạn văn dài, nới lỏng truy vấn `OR` theo tỷ lệ từ khớp, hoặc cài extension BM25 chuyên dụng như `pg_search` (ParadeDB) — hiệu năng và khả năng chịu lỗi gõ của PostgreSQL có thể tốt hơn đáng kể (đánh đổi bằng chi phí tự duy trì thuật toán xếp hạng hoặc đóng gói image PostgreSQL tuỳ biến).

### 4.2 So sánh Chi phí Vận hành & Mức độ Dễ Rò rỉ Quyền (ACL Leak Surface)

| Khía cạnh | Meilisearch `v1.12` + PostgreSQL Post-Check (`ADR-0003` + `ADR-0010`) | PostgreSQL 16 FTS (`tsvector + unaccent + pg_trgm`) |
|---|---|---|
| **Chi phí Vận hành** | **Trung bình:** Thêm `1` container (`~256–310 MiB` RAM ở `50k` docs, cấu hình `mem_limit: 512m..768m`), cần Worker đồng bộ từ `outbox_events` và lệnh CLI `search:reindex` + `search:check-consistency`. Đổi lại PostgreSQL chính hoàn toàn rảnh tải khỏi các truy vấn fuzzy nặng; dữ liệu Meilisearch là dữ liệu dẫn xuất (tái tạo lại 100% từ PostgreSQL trong `~6 giây` cho `50k` docs, không cần sao lưu riêng). | **Thấp về số thành phần, cao về rủi ro nghẽn DB chính:** `0` container mới, `0` worker đồng bộ index; nhưng truy vấn `pg_trgm` chịu lỗi gõ chiếm CPU rất nặng (`~2,8s/query`), có thể làm nghẽn pool kết nối và kéo chậm cả luồng gửi tin nhắn chat / lưu CRDT trên PostgreSQL chính. |
| **Mức độ Dễ Rò rỉ Quyền** | **Cao hơn nếu chỉ dựa vào index ngoài, nhưng giảm về `0` khi cưỡng chế kiến trúc 2 lớp `ADR-0010`:** (1) Lỗi ghép chuỗi filter hoặc trễ đồng bộ Outbox (`1–2 giây` sau khi thu hồi quyền/archive/xoá) có thể làm index Meilisearch trả dư ứng viên cũ; (2) **Bắt buộc** dựng biểu thức filter bằng danh sách UUID lấy từ server (tuyệt đối không nối chuỗi người dùng nhập vào `filter`), kết hợp **Live PostgreSQL `postCheck` trong `withTenantTx` (`FORCE RLS`)** loại bỏ ứng viên mất quyền trước khi trả kết quả/snippet và ẩn `totalHits` thô. Trong toàn bộ `3.240` lượt đo của `SPIKE-03B` ghi nhận **`0` rò rỉ** từ `12` `TRAP_DOCS`. | **Thấp tự nhiên về độ trễ đồng bộ:** Chạy trực tiếp trên bảng nguồn (hoặc bảng search chung DB) dưới `FORCE RLS` nên vừa thu hồi quyền xong có hiệu lực `0 ms`. Tuy vậy lập trình viên vẫn phải viết đúng điều kiện `EXISTS`/`DRAFT`/`ARCHIVED` phức tạp cho cả 5 loại thực thể trong một câu `UNION ALL` lớn. |

---

## 5. Kết Luận & Đề Xuất Quyết Định (Chờ Duyệt Trước Khi Qua Bước 2)

1. **Đối chiếu với tiêu chí khoá trước khi chạy:**
   - Bản thân **Meilisearch với bộ lọc `acl_tokens`** đạt **`p95 = 9,17 ms / 11,38 ms / 11,86 ms`** và **`p99 = 11,88 ms / 15,07 ms / 18,27 ms`** tại `100 / 300 / 500` phạm vi quyền (`0` lỗi parser hay giới hạn độ dài truy vấn ở payload `21,7 KB`), thấp hơn gần **`9 lần`** so với ngưỡng `p95 < 100 ms` và **`11 lần`** so với ngưỡng `p99 < 200 ms`.
   - Ngay cả khi tính gộp cả **2 lượt truy vấn PostgreSQL `FORCE RLS` (lấy quyền + hậu kiểm 60 ứng viên)** trong **`MeiliHybridE2E`**, số gộp 3 vòng đạt **`p95 = 72,63 / 80,08 / 78,64 ms`** và **`p99 = 89,50 / 86,98 / 93,63 ms`** (`< 100 ms` / `< 200 ms`; riêng Vòng 3 có mốc đơn lẻ đạt `85,18 ms` và `89,57 ms` do chi phí 2 round-trip PostgreSQL qua Docker Desktop macOS).
   - Đối thủ **PostgreSQL FTS** hoặc **mất hoàn toàn khả năng chịu lỗi gõ phím (`0/14`)** và vẫn vượt ngưỡng ở `300/500` scopes (`p95 = 134,83–140,01 ms`), hoặc khi bật fallback `pg_trgm` để đạt `56/56` thì độ trễ vọt lên **`p95 = 2.772–2.843 ms` (`~2,8 giây`)**.
2. **Đề xuất kiến trúc cho GĐ5 (trình duyệt):**
   - **Giữ quyết định chọn Meilisearch (`v1.12`) kết hợp Live PostgreSQL Post-Check Fail-Closed theo [ADR-0003](../03-architecture/adr/ADR-0003-search-engine-meilisearch-vs-opensearch-pgfts.md) và [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md)**, đồng thời giữ chuẩn hoá `foldVietnamese` (`đ→d` + bỏ dấu NFD) và **chưa cần phức tạp hoá bằng gộp nhóm quyền** ở quy mô `<= 500` phạm vi quyền.
   - Ở Bước 2 (GĐ5), tối ưu nhẹ phần `postCheck` trong API (gom kiểm tra quyền trong 1 transaction `withTenantTx` gọn cho đúng lô ứng viên trả về) để kéo thêm biên an toàn cho độ trễ tổng thể E2E.
