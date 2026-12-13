import { NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import { prisma } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import bcrypt from "bcryptjs";

const DEFAULT_ADMIN_EMAIL = "lukasreinle0@gmail.com";
const LOGIN_RATE_LIMIT_MAX = 10;
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export function getAdminEmail(): string {
  return (process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function isEmailWhitelisted(emailLower: string): Promise<boolean> {
  if (emailLower === getAdminEmail()) {
    return true;
  }

  const whitelisted = await prisma.whitelistedEmail.findUnique({
    where: { email: emailLower },
  });

  if (whitelisted) {
    return true;
  }

  const whitelistStr = process.env.WHITELISTED_EMAILS;
  if (whitelistStr) {
    const allowedEmails = whitelistStr
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (allowedEmails.includes(emailLower)) {
      await prisma.whitelistedEmail.upsert({
        where: { email: emailLower },
        update: {},
        create: { email: emailLower },
      });
      return true;
    }
  }

  return false;
}

export const authOptions: NextAuthOptions = {
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
      authorization: {
        params: {
          scope: "openid email profile https://www.googleapis.com/auth/drive.readonly",
        },
      },
    }),
    CredentialsProvider({
      name: "Credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const emailLower = normalizeEmail(credentials.email);

        // Rate-limit credential login attempts per email
        const rateLimit = checkRateLimit(
          `login:${emailLower}`,
          LOGIN_RATE_LIMIT_MAX,
          LOGIN_RATE_LIMIT_WINDOW_MS
        );
        if (!rateLimit.allowed) {
          console.warn(`[Security] Rate limit exceeded for credentials login: ${emailLower}`);
          return null;
        }

        // Verify email is still whitelisted before validating credentials
        const allowed = await isEmailWhitelisted(emailLower);
        if (!allowed) {
          return null;
        }

        const user = await prisma.user.findFirst({
          where: {
            email: { equals: emailLower, mode: "insensitive" },
          },
        });

        if (!user || !user.password) {
          return null;
        }

        const isPasswordValid = await bcrypt.compare(credentials.password, user.password);

        if (!isPasswordValid) {
          return null;
        }

        return {
          id: user.id,
          email: normalizeEmail(user.email),
          name: user.name,
          role: user.role,
        };
      },
    }),
  ],
  session: {
    strategy: "jwt",
    maxAge: 7 * 24 * 60 * 60, // 7 days instead of 30 days
  },
  callbacks: {
    async signIn({ user, account }) {
      if (!user.email) return false;
      const emailLower = normalizeEmail(user.email);
      const adminEmail = getAdminEmail();

      // Super admin is always whitelisted
      if (emailLower === adminEmail) {
        await prisma.whitelistedEmail.upsert({
          where: { email: emailLower },
          update: {},
          create: { email: emailLower },
        });
      } else {
        const allowed = await isEmailWhitelisted(emailLower);
        if (!allowed) {
          return false; // Access Denied
        }
      }

      if (account?.provider === "google") {
        const existingUser = await prisma.user.findFirst({
          where: {
            email: { equals: emailLower, mode: "insensitive" },
          },
        });
        const isAdmin = emailLower === adminEmail;
        const role = isAdmin ? "ADMIN" : "USER";

        if (!existingUser) {
          await prisma.user.create({
            data: {
              email: emailLower,
              name: user.name || "Google User",
              image: user.image,
              role,
            },
          });
        } else {
          const updates: { role?: string; email?: string; image?: string | null } = {};
          if (isAdmin && existingUser.role !== "ADMIN") {
            updates.role = "ADMIN";
          }
          if (existingUser.email !== emailLower) {
            updates.email = emailLower;
          }
          if (user.image && existingUser.image !== user.image) {
            updates.image = user.image;
          }
          if (Object.keys(updates).length > 0) {
            await prisma.user.update({
              where: { id: existingUser.id },
              data: updates,
            });
          }
        }
      }
      return true;
    },
    async jwt({ token, user, account }) {
      if (account) {
        token.accessToken = account.access_token;
      }

      const rawEmail = token.email || user?.email;
      if (rawEmail) {
        const emailLower = normalizeEmail(rawEmail);
        token.email = emailLower;

        // Re-verify whitelist membership so removed accounts lose access immediately
        const stillAllowed = await isEmailWhitelisted(emailLower);
        if (!stillAllowed) {
          token.revoked = true;
          delete token.sub;
          delete token.role;
          delete token.accessToken;
          return token;
        }

        const dbUser = await prisma.user.findFirst({
          where: {
            email: { equals: emailLower, mode: "insensitive" },
          },
        });
        if (dbUser) {
          token.revoked = false;
          token.sub = dbUser.id; // Map to database CUID
          token.role = dbUser.role;
        } else {
          token.revoked = true;
          delete token.sub;
          delete token.role;
          delete token.accessToken;
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (token.revoked || !token.sub) {
        if (session.user) {
          session.user.id = "";
          session.user.role = "";
        }
        session.accessToken = undefined;
        return session;
      }

      if (session.user) {
        session.user.id = token.sub;
        session.user.role = token.role || "USER";
      }
      session.accessToken = token.accessToken;
      return session;
    },
  },
  pages: {
    signIn: "/login",
  },
  secret: process.env.NEXTAUTH_SECRET,
};
