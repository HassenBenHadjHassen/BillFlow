import db from "@/lib/db";
import { UpdateProfileInput, ChangePasswordInput } from "@/schemas";
import { hashPassword, verifyPassword } from "@/lib/auth";

export class SettingsService {
  /**
   * Retrieves company settings or initializes default settings
   */
  static async getCompanySettings() {
    const saved = await db.companySettings.findFirst({ orderBy: { id: "asc" } });
    return saved ?? db.companySettings.upsert({ where: { id: 1 }, create: {}, update: {} });
  }

  static async getUserProfile(userId: string) {
    return db.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, createdAt: true, updatedAt: true },
    });
  }

  static async updateProfile(userId: string, data: UpdateProfileInput) {
    return db.user.update({
      where: { id: userId },
      data: {
        name: data.name,
        email: data.email,
      },
    });
  }

  static async changePassword(userId: string, data: ChangePasswordInput) {
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user || !user.passwordHash) throw new Error("User not found");

    const validCurrent = await verifyPassword(data.currentPassword, user.passwordHash);
    if (!validCurrent) {
      throw new Error("Current password is incorrect");
    }

    const newHash = await hashPassword(data.newPassword);
    await db.user.update({
      where: { id: userId },
      data: { passwordHash: newHash },
    });

    return { success: true };
  }
}
