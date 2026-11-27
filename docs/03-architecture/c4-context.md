# C4 Level 1: System Context Diagram — NexusHub

**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [PRD.md](../00-vision/PRD.md), [c4-container.md](./c4-container.md)

---

```mermaid
flowchart TB
  Member["Nhân viên / Admin / Knowledge Owner\n(P1, P2, P3, P4 - Trình duyệt Web)"]
  Guest["Khách mời bên ngoài\n(P5 - Guest giới hạn phạm vi)"]

  NexusHub["NexusHub Platform\n(Chat Realtime + Soạn thảo Cộng tác + Wiki + Tìm kiếm theo quyền)"]

  IdP["External IdP / Mock OIDC\n(Google OAuth / OIDC SSO - Adapter ở GĐ2, Mock hoàn thiện ở GĐ6)"]
  SMTP["Email Relay / Mailpit (Dev Optional Profile)\n(Tuỳ chọn gửi link mời; mặc định copy link)"]

  Member -->|"HTTPS & WSS (443)"| NexusHub
  Guest -->|"HTTPS & WSS (443, bị giới hạn ACL)"| NexusHub
  NexusHub -.->|"OIDC / OAuth2 PKCE (GĐ6)"| IdP
  NexusHub -.->|"SMTP Optional (Dev)"| SMTP
```

## Mô tả ranh giới Hệ thống
- **Bên trong ranh giới NexusHub:** Toàn bộ giao diện web, API nghiệp vụ, Realtime WebSocket Gateway, Background Workers, PostgreSQL, Redis, Meilisearch và MinIO (chạy cục bộ qua `docker compose up`).
- **Bên ngoài ranh giới (tuỳ chọn):**
  - **IdP / OIDC:** Interface chuẩn có từ GĐ2; Mock OIDC container chỉ bật khi kiểm thử SSO ở GĐ6 (`FR-AUTH-02`).
  - **SMTP / Mailpit:** Luồng mời thành viên MVP Lõi mặc định sinh link mời copy trực tiếp; Mailpit chạy ở profile phụ nếu muốn test gửi email qua SMTP.
