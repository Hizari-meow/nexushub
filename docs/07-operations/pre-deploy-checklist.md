# Danh sách Kiểm tra Trước Khi Triển khai Công khai (Pre-Deploy Checklist) — NexusHub

**Trạng thái hiện tại:** Dự án đang **chạy cục bộ (local development & local verification)**; việc **triển khai công khai (HTTPS / Internet)** được quyết định dời xuống **bước cuối cùng** sau khi hoàn tất các phân hệ chức năng cốt lõi.  
**Tài liệu liên quan:** [deployment-guide.md](../04-operations/deployment-guide.md) · [runbook.md](../04-operations/runbook.md) · [risk-register.md](../08-project/risk-register.md)

---

> [!IMPORTANT]
> **Nguyên tắc cổng chặn (Release Gate):** Không mở lưu lượng công khai (`80/443`) trên máy chủ thật cho tới khi **100% các mục `[ ]` dưới đây đạt đủ Tiêu chí Hoàn thành** và có bằng chứng lệnh đầu ra lưu kèm biên bản phát hành.

---

## 1. Build Lại Image Cuối & Smoke Test Trên Đúng Image Phát hành

Ở cuối GĐ6 có thay đổi nhỏ sau lần build image kiểm thử cục bộ, và các giai đoạn tính năng tiếp theo (như GĐ5 Tìm kiếm) sẽ bổ sung mã nguồn mới. Trước khi lên máy chủ thật phải build mới hoàn toàn từ commit phát hành cuối cùng.

- [ ] **1.1 Build sạch toàn bộ image production gắn nhãn commit SHA (`--no-cache`):**
  - Build lại toàn bộ dịch vụ (`api`, `gateway`, `worker`, `web`, và dịch vụ search nếu bật theo ADR-0003) từ cây Git sạch trên nhánh `main`, gắn tag bất biến `nexushub/<service>:<git-sha>` thay vì chỉ dùng tag `:prod` trôi nổi.
  - **Tiêu chí hoàn thành:** `docker compose -f docker-compose.prod.yml build --no-cache` thoát mã `0`; `docker inspect` xác nhận `User != root` (`uid=1001`), filesystem `ReadonlyRootfs=true`, và kích thước từng image được ghi nhận lại vào biên bản release.
- [ ] **1.2 Chạy Smoke Test trên chính bộ image cuối vừa build:**
  - Khởi chạy stack từ đúng tag `<git-sha>`, chạy migration qua profile `migrate` (`nexushub_schema_owner`), sau đó chạy [smoke-test-prod.mjs](../../scripts/smoke-test-prod.mjs).
  - **Tiêu chí hoàn thành:** `smoke-test-prod.mjs` pass `100%` (health/ready, cookie `__Host-`, HSTS/CSP headers, chặn `/internal/*`, gửi/nhận chat qua WSS, mở tài liệu Yjs CRDT, tạo/đọc trang Wiki) trên đúng digest image sẽ đẩy lên máy chủ.

---

## 2. Cứng hoá Sao lưu, Mã hoá Off-Site & Kiểm tra Khôi phục Định kỳ

Hiện tại [backup-pg.sh](../../scripts/backup-pg.sh) và [verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs) mới chứng minh chu trình `pg_dump -> pg_restore -> CI-RLS-CHECK` trên cùng máy cục bộ bằng tài khoản `PG_OWNER_USER`.

- [ ] **2.1 Tách Role PostgreSQL chuyên biệt quyền tối thiểu cho `pg_dump` (`nexushub_backup_reader`):**
  - Tạo role chỉ đọc (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` + `GRANT CONNECT`, `GRANT USAGE ON SCHEMA public`, `GRANT SELECT ON ALL TABLES/SEQUENCES IN SCHEMA public` kèm policy đọc sao lưu hoặc `BYPASSRLS` được kiểm soát chặt nếu và chỉ nếu phục vụ `pg_dump` toàn cục, không có quyền `INSERT/UPDATE/DELETE/DDL`) thay cho dùng superuser `PG_OWNER_USER` trong cron hàng ngày.
  - **Tiêu chí hoàn thành:** [backup-pg.sh](../../scripts/backup-pg.sh) chạy thành công với `DATABASE_BACKUP_URL` của `nexushub_backup_reader`; thử `DELETE`/`UPDATE`/`DROP` bằng role này bị PostgreSQL từ chối với mã `42501`.
- [ ] **2.2 Đối chiếu số dòng từng bảng (Per-Table Row Count) khi kiểm tra khôi phục:**
  - Mở rộng [verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs) đếm `COUNT(*)` trên **tất cả các bảng nghiệp vụ** (bao gồm các partition `messages_*`, `doc_yjs_updates`, `wiki_pages`, `wiki_links`, `users`, `workspaces`, `audit_logs`, ...) trước khi dump và sau khi `pg_restore` sang DB sạch, kết hợp chạy lại toàn bộ `CI-RLS-CHECK`.
  - **Tiêu chí hoàn thành:** Script báo khớp chính xác `100%` số dòng từng bảng giữa DB nguồn và DB khôi phục, `0` bảng thiếu `ENABLE + FORCE RLS`, và kiểm tra quyền 4 role (`app_rls_user`, `worker_system_user`, `auth_lookup_user`, `nexushub_schema_owner`) pass hoàn toàn.
- [ ] **2.3 Mã hoá bản sao lưu & đẩy tự động sang kho Off-Site độc lập:**
  - Mã hoá tệp `.dump` ngay trước khi rời đĩa bằng `age` (public key bất đối xứng, private key giữ offline trong trình quản lý bí mật, không đặt private key giải mã trên cùng VPS) hoặc `gpg`, sau đó đẩy lên Object Storage khác vùng/nhà cung cấp (S3 / Cloudflare R2 / Backblaze B2) bằng `rclone` hoặc `aws s3 cp` với IAM key chỉ có quyền `PutObject`/`ListBucket` (chống ransomware xoá ngược bản backup cũ qua Object Lock / Versioning).
  - **Tiêu chí hoàn thành:** Tệp trên bucket từ xa ở dạng `.dump.age` (không đọc được nếu không có private key), xoá thử từ VPS bằng credential backup bị từ chối (`AccessDenied` cho `DeleteObject`), và giải mã thử trên máy khác khôi phục thành công.
- [ ] **2.4 Chính sách lưu giữ (Retention Policy) & Diễn tập khôi phục định kỳ:**
  - Áp dụng lịch giữ bản sao lưu theo tầng (ví dụ: `7` bản ngày + `4` bản tuần + `3` bản tháng trên kho off-site; trên đĩa cục bộ chỉ giữ tối đa `24–48 giờ`) và lịch diễn tập khôi phục tự động/bán tự động hàng tháng.
  - **Tiêu chí hoàn thành:** Lifecycle rule trên Object Storage hoạt động đúng cấu hình; có biên bản diễn tập khôi phục thực tế đầu tiên ghi rõ thời gian tải về + giải mã + `pg_restore` (đối chiếu với mục tiêu RPO/RTO trong [deployment-guide.md](../04-operations/deployment-guide.md)).

---

## 3. Đối chiếu Giới hạn Bộ nhớ (`mem_limit`) Với Thiết kế Phòng Cộng tác & Hành vi Sát Trần

Trong [docker-compose.prod.yml](../../docker-compose.prod.yml), `gateway` đang đặt `mem_limit: 1024m` và `YJS_MAX_ROOMS_PER_GATEWAY: 1000`. Theo số đo GĐ4a, mỗi phòng nhỏ chiếm `~1 MiB` V8 heap, nhưng trần kích thước một tài liệu `MAX_DOC_STATE_BYTES` là `5 MiB` — nếu hàng trăm phòng tài liệu lớn cùng mở đồng thời cộng với bộ đệm WebSocket chat, tiến trình có thể chạm trần `1024m` và bị Linux OOM-killer giết đột ngột (`SIGKILL`, mất tối đa ~400 ms buffer chưa flush).

- [ ] **3.1 Cân chỉnh toán học giữa `mem_limit`, `--max-old-space-size` và `YJS_MAX_ROOMS_PER_GATEWAY`:**
  - Đặt tường minh `NODE_OPTIONS="--max-old-space-size=<heap_mb>"` thấp hơn `mem_limit` tối thiểu `25–30%` (dành chỗ cho RSS ngoài V8 heap, buffer `ws`/TLS, `Uint8Array` Yjs) và hạ `YJS_MAX_ROOMS_PER_GATEWAY` tương ứng với RAM thật của VPS (ví dụ trên container `1024m`: đặt `--max-old-space-size=768` và hạ `YJS_MAX_ROOMS_PER_GATEWAY=250..300`, hoặc nâng `mem_limit: 2048m..4096m` nếu giữ `1.000` phòng). Kiểm tra tương tự cho `postgres` (`shared_buffers`, `work_mem` vs `mem_limit`), `redis` (`maxmemory` < `mem_limit`), `api`, `worker`, và dịch vụ Search.
  - **Tiêu chí hoàn thành:** Bảng tính dung lượng RAM từng container tổng hợp `< 80%` RAM vật lý máy chủ; không dịch vụ nào có cấu hình heap/cache cao hơn hoặc bằng `mem_limit` của container.
- [ ] **3.2 Kiểm thử hành vi sát giới hạn bộ nhớ (Near-Limit Graceful Degradation):**
  - Bổ sung ngưỡng bảo vệ sớm theo `process.memoryUsage().rss` / `heapUsed` trên Gateway (ví dụ khi vượt `80%` `mem_limit`: chủ động flush + thu hồi sớm các phòng rảnh và từ chối mở phòng Yjs mới với mã đóng `4013` trước khi bị kernel OOM-kill).
  - **Tiêu chí hoàn thành:** Bài test ép mở liên tiếp các phòng Yjs lớn trên container giới hạn RAM chứng minh Gateway trả mã đóng `4013` có kiểm soát, `0` lần container bị `OOMKilled=true` (`docker inspect --format '{{.State.OOMKilled}}'`), và các kết nối chat hiện hữu vẫn sống.

---

## 4. Định tuyến Cảnh báo Tới Người Nhận Thật (Alert Routing)

Hiện tại bộ rule Prometheus trong [alerts.yml](../../deploy/prometheus/alerts.yml) đã định nghĩa cảnh báo (service down, lỗi 5xx, lag outbox/compaction, đầy bộ nhớ), nhưng chưa nối kênh thông báo tới người vận hành.

- [ ] **4.1 Cấu hình Alertmanager nối tới kênh nhận tin trực (Slack / Telegram / Email / Pager):**
  - Triển khai Alertmanager trong mạng giám sát nội bộ, cấu hình receiver thật kèm cơ chế gom nhóm (`group_wait`, `repeat_interval`) và cảnh báo "Dead Man's Switch" / heartbeat giám sát ngoài máy chủ (Uptime monitor bên ngoài phòng trường hợp cả VPS mất điện/mạng).
  - **Tiêu chí hoàn thành:** Bắn thử một cảnh báo giả lập (`amtool` hoặc tạm dừng `worker` > ngưỡng cảnh báo) và xác nhận tin nhắn cảnh báo + tin nhắn `RESOLVED` đến tận điện thoại/hộp thư người vận hành trong `< 2 phút`.

---

## 5. Bảo vệ Mật khẩu Khi Chạy `bootstrap-admin`

- [ ] **5.1 Chặn tuyệt đối truyền mật khẩu qua tham số dòng lệnh CLI & tránh lộ qua biến môi trường shell:**
  - Cập nhật [bootstrap-admin.ts](../../scripts/bootstrap-admin.ts) để: (a) **từ chối ngay lập tức (`exit 1`)** nếu phát hiện bất kỳ cờ dòng lệnh nào chứa mật khẩu (`--password`, `-p`, hoặc đối số vị trí thừa trong `process.argv` — vì `process.argv` hiển thị công khai cho mọi tiến trình qua `ps aux` / `/proc/<pid>/cmdline`); (b) ưu tiên đọc mật khẩu từ **prompt ẩn trên TTY** (không echo ký tự) hoặc từ đường dẫn tệp bí mật `ADMIN_PASSWORD_FILE` (`chmod 600` / Docker secret `/run/secrets/...`) hoặc `stdin`, tránh gõ thẳng `ADMIN_PASSWORD=...` lưu vào `~/.bash_history` / `~/.zsh_history`.
  - **Tiêu chí hoàn thành:** Unit test xác nhận truyền `--password` hoặc `-p` bị từ chối với mã lỗi khác `0`; chạy thực tế qua TTY ẩn hoặc `ADMIN_PASSWORD_FILE` tạo thành công Admin + Workspace đầu tiên mà `ps aux` và shell history không chứa chuỗi mật khẩu.

---

## 6. Kiểm soát Chế độ Đăng ký (`REGISTRATION_MODE`) & Chống Lạm dụng

Hiện tại `POST /api/v1/auth/register` đang mở cho luồng phát triển cục bộ, nếu đưa thẳng ra Internet công khai sẽ cho phép bất kỳ bot/người lạ nào tự tạo tài khoản và workspace tiêu tốn tài nguyên.

- [ ] **6.1 Hiện thực biến cấu hình `REGISTRATION_MODE` (`open` | `invite` | `closed`):**
  - Khi `NODE_ENV=production`, giá trị mặc định bắt buộc là **`closed`** (hoặc **`invite`** nếu dùng luồng thư mời có token ký/hết hạn):
    - `closed`: `POST /api/v1/auth/register` trả `403 Forbidden` (chỉ tạo tài khoản đầu tiên qua công cụ quản trị nội bộ/cờ bootstrap một lần hoặc do Owner/Admin thêm).
    - `invite`: chỉ cho phép đăng ký khi kèm invite token hợp lệ chưa hết hạn khớp email được mời vào workspace.
    - `open`: chỉ bật khi người vận hành khai báo tường minh cho môi trường nội bộ/thử nghiệm.
  - **Tiêu chí hoàn thành:** Integration test phủ đủ 3 chế độ `closed`, `invite`, `open` và kiểm tra mặc định khi `NODE_ENV=production` không đặt biến thì tự khoá ở `closed`/`invite`.
- [ ] **6.2 Rate Limit nghiêm ngặt riêng cho Endpoint Đăng ký & Xác thực:**
  - Áp giới hạn tần suất theo IP (qua `TRUST_PROXY` đã cấu hình đúng từ Caddy) trên `POST /api/v1/auth/register` (ví dụ `<= 5` lượt / giờ / IP) tách biệt với rate limit đăng nhập.
  - **Tiêu chí hoàn thành:** Integration test bắn vượt ngưỡng nhận đúng `429 Too Many Requests` kèm header `Retry-After` và ghi nhận metric chặn.

---

## 7. Chế độ `DEMO` Công khai Tách biệt (Nếu Mở Trang Trải nghiệm Cho Khách)

Nếu muốn mở một địa chỉ công khai cho nhà tuyển dụng / người xem thử nghiệm tự do mà không ảnh hưởng tới môi trường sử dụng thật:

- [ ] **7.1 Cô lập hoàn toàn hạ tầng & dữ liệu của bản Demo:**
  - Chạy bản Demo trên **instance / database / Redis / domain hoàn toàn tách biệt** (`demo.example.com`) với hạn mức tài nguyên thấp, giới hạn kích thước tài liệu/tin nhắn chặt hơn và không chứa bất kỳ dữ liệu nội bộ thật nào.
- [ ] **7.2 Cơ chế tự động Reset định kỳ & Banner cảnh báo rõ ràng:**
  - Cron tự động xoá sạch dữ liệu và nạp lại dữ liệu mẫu sạch mỗi `N` giờ (ví dụ mỗi `6` hoặc `24` giờ), kèm **Banner cố định trên đầu giao diện** ghi rõ: *"Môi trường Demo công khai — dữ liệu hiển thị cho người dùng thử khác và tự động xoá định kỳ mỗi X giờ; vui lòng không nhập thông tin nhạy cảm."*
  - **Tiêu chí hoàn thành:** Kiểm tra giao diện thấy rõ banner khi `NEXT_PUBLIC_DEMO_MODE=true`; job reset chạy lặp không gây treo kết nối và khôi phục đúng trạng thái mẫu ban đầu.

---

## 8. Chuẩn bị Máy chủ & Kiểm tra Bảo mật Từ Bên Ngoài (External Verification)

> [!WARNING]
> **Lưu ý cực kỳ quan trọng về Docker & Tường lửa Linux (`ufw` / `iptables`):** Khi khai báo `ports:` trong Docker Compose (ví dụ `"5432:5432"`), Docker Engine tự chèn quy tắc vào chuỗi `DOCKER` ở bảng `nat`/`PREROUTING` của `iptables`, **đi vòng qua (bypass) hoàn toàn cấu hình `ufw deny` thông thường trên host!** Vì vậy: (1) tuyệt đối **chỉ** service `caddy` được phép có mục `ports:` (`80:80`, `443:443`) trong [docker-compose.prod.yml](../../docker-compose.prod.yml), mọi service khác (`postgres`, `redis`, `api`, `gateway`, `worker`, `meilisearch`) không được khai báo `ports:`; (2) cấu hình thêm tường lửa mức Cloud Security Group / VPC Firewall ở phía nhà cung cấp hạ tầng chỉ mở đúng TCP `80`, TCP/UDP `443` (và cổng SSH giới hạn IP quản trị).

- [ ] **8.1 Cứng hoá máy chủ Linux trước khi cài đặt:**
  - Tắt đăng nhập SSH bằng mật khẩu (`PasswordAuthentication no`, chỉ dùng SSH Ed25519 key), bật tự động cập nhật bản vá bảo mật hệ điều hành, bật Cloud Firewall chặn toàn bộ cổng vào trừ `80/443` và SSH quản trị, cấu hình giới hạn kích thước log Docker (`json-file` với `max-size: "20m"`, `max-file: "5"`) để tránh đầy ổ đĩa.
  - **Tiêu chí hoàn thành:** Thử SSH bằng mật khẩu bị từ chối; `docker info` / cấu hình daemon có giới hạn log rotation.
- [ ] **8.2 Quét cổng từ mạng bên ngoài (External Port Scan):**
  - Từ một máy khác ngoài mạng máy chủ, chạy `nmap -Pn -p 1-65535 <PUBLIC_IP>` (hoặc tối thiểu quét dải cổng phổ biến + `3005, 3100, 3101, 3102, 5432, 5436, 6379, 6382, 7700, 7702, 9090`).
  - **Tiêu chí hoàn thành:** Kết quả quét từ Internet bên ngoài **chỉ mở duy nhất `80/tcp` và `443/tcp` (cùng SSH quản trị nếu không đi qua VPN/bastion)**; toàn bộ cổng DB, Redis, API, Gateway, Worker, Search, Prometheus đều `filtered`/`closed`.
- [ ] **8.3 Kiểm tra Chứng chỉ TLS & HTTP Security Headers từ bên ngoài:**
  - Kiểm tra bằng `curl -sSI https://<DOMAIN>` và `openssl s_client -connect <DOMAIN>:443 -servername <DOMAIN>`: HTTP `80` tự chuyển hướng `308`/`301` sang HTTPS `443`, chứng chỉ TLS hợp lệ (không tự ký), TLS `1.2/1.3`.
  - **Tiêu chí hoàn thành:** Phản hồi HTTPS có đủ `Strict-Transport-Security`, `Content-Security-Policy` (có `frame-ancestors 'none'`, `object-src 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy`, và cookie refresh mang tiền tố `__Host-` + `Secure; HttpOnly; SameSite=Lax`.
- [ ] **8.4 Xác minh chặn tuyệt đối các đường dẫn nội bộ (`/internal/*` và `/metrics`):**
  - Từ mạng ngoài, gọi thử `curl -i https://<DOMAIN>/internal/v1/chat/messages`, `https://<DOMAIN>/api/v1/internal/health`, và `https://<DOMAIN>/metrics`.
  - **Tiêu chí hoàn thành:** Tất cả đều trả về **`HTTP 404`** từ [Caddyfile.prod](../../deploy/caddy/Caddyfile.prod), không lộ metrics Prometheus hay bất kỳ endpoint nội bộ nào ra ngoài Internet.
- [ ] **8.5 Kiểm tra kết nối `WSS` thật & Chạy `smoke-test-prod.mjs` từ máy bên ngoài:**
  - Chạy `BASE_URL=https://<DOMAIN> WS_URL=wss://<DOMAIN> ... node --experimental-strip-types scripts/smoke-test-prod.mjs` từ máy cá nhân qua Internet thật tới máy chủ.
  - **Tiêu chí hoàn thành:** Handshake `wss://` cho cả `/ws/chat` và `/ws/docs/:docId` thành công qua reverse proxy TLS, toàn bộ bước kiểm tra trong `smoke-test-prod.mjs` xanh `100%`.
