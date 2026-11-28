import crypto from "node:crypto";
import { Injectable } from "@nestjs/common";
import argon2 from "argon2";

/**
 * Chuỗi băm giả dùng khi email không tồn tại để cân bằng thời gian phản hồi
 * (ngăn attacker suy đoán email qua timing attack).
 */
const DUMMY_ARGON2_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$YWFhYWFhYWFhYWFhYWFhYQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/**
 * Chọn Argon2id (OWASP baseline m=19456 KiB, t=2, p=1) thay cho bcrypt vì:
 * - Chống tấn công phần cứng GPU/ASIC nhờ memory-hard;
 * - Không bị giới hạn cắt 72 byte của bcrypt (phù hợp chính sách passphrase dài <= 128 ký tự).
 */
@Injectable()
export class PasswordService {
  async hashPassword(plain: string): Promise<string> {
    return argon2.hash(plain, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
  }

  async verifyPassword(storedHash: string | null | undefined, plain: string): Promise<boolean> {
    const targetHash = storedHash && storedHash.length > 0 ? storedHash : DUMMY_ARGON2_HASH;
    try {
      const ok = await argon2.verify(targetHash, plain);
      return Boolean(storedHash) && ok;
    } catch {
      return false;
    }
  }

  sha256Hex(raw: string): string {
    return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
  }

  constantTimeEqual(a: string, b: string): boolean {
    const bufA = crypto.createHash("sha256").update(a, "utf8").digest();
    const bufB = crypto.createHash("sha256").update(b, "utf8").digest();
    return crypto.timingSafeEqual(bufA, bufB);
  }
}
