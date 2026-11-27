# ADR-0009: Chiến lược Observability & Tracing Xuyên Biên giới (HTTP ↔ WS ↔ Outbox ↔ Worker)

- **Trạng thái:** Accepted (Bổ sung bắt buộc để mở khoá GĐ2)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]` & `[VAI: DevOps / SRE]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
NexusHub có nhiều tiến trình phối hợp (`Next.js Web`, `NestJS API`, `Realtime Gateway`, `Outbox Relay & Workers`). Để đo được các chỉ số bất biến trong `SRS.md` (`db_write_ms`, `outbox_relay_ms`, `gw_push_ms` ở `NFR-01`), điều tra lỗi mất tin hoặc rò rỉ kết nối, và đáp ứng DoD ở GĐ2, cần một chuẩn Observability thống nhất từ ngày đầu.

## 2. Lựa chọn đã xem xét (Options Considered)
- **Chỉ ghi `console.log` cục bộ:** Không truy vết được một tin nhắn đi qua Gateway → Internal API → `outbox_events` → Worker → Redis Pub/Sub → Gateway thứ 2. → *Loại.*
- **OpenTelemetry SDK + Pino Structured JSON + Prometheus `/metrics` (chạy trên Docker Compose `obs` profile):** Chuẩn công nghiệp, nhẹ trong app (chỉ bật exporter khi có OTel Collector, không chết app nếu tắt profile `obs`).

## 3. Quyết định (Decision)
1. **Tracing xuyên tiến trình (Distributed TraceContext):**
   - HTTP REST & Internal RPC (`/internal/v1/*`): lan truyền W3C `traceparent` header.
   - WebSocket (`realtime-protocol.md` §3.1): mọi envelope JSON mang trường `traceId`; Gateway tạo root span cho `chat.send` và bơm `traceparent` vào header gọi Internal API.
   - Transactional Outbox (`data-model.md` §3.5): cột `outbox_events.trace_id` lưu `traceparent` lúc commit DB để Outbox Relay và Search Worker nối tiếp cùng một trace!
2. **Structured Logging (`pino`):**
   - Log JSON chuẩn có `traceId`, `workspaceId` (không log nội dung tin nhắn nhạy cảm, token, password, cookie, ticket). Cấu hình `pino.redact` bắt buộc cho `req.headers.authorization`, `cookie`, `password`, `token`, `ticket`.
3. **Prometheus Metrics (`/metrics`):**
   - Gateway: `ws_active_connections`, `ws_outbound_queue_dropped_total`, `chat_e2e_relay_latency_ms` (histogram).
   - API/Worker: `db_tx_duration_ms`, `outbox_pending_count`, `outbox_relay_lag_ms`, `outbox_dlq_total`, `http_requests_total` (phân theo module & status code).
4. **Endpoints Sức khoẻ:** `/healthz` (liveness) và `/readyz` (kiểm tra kết nối PG + Redis) cho cả API và Gateway.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Đo tách bạch được thời gian ghi DB vs Outbox Relay vs Gateway push để đối chiếu `NFR-01` & `SPIKE-01`; không rò bí mật ra log.
- **Đánh đổi:** Thêm container OTel Collector + Prometheus + Grafana tốn ~0.6–1.2 GB RAM → đặt trong Docker profile `obs` (`capacity-assumptions.md` §2) để máy dev chỉ bật khi cần đo/debug.

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Nếu lưu lượng trace 100% làm tốn CPU/disk khi test tải → bật head-based sampling (ví dụ 10% request thường, 100% request lỗi/chậm > 300ms).
