import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import type { AuthResponse, LoginInput, PublicUser, SignupInput } from './auth.types.js';
import { signAuthToken, type JwtConfig } from './jwt.js';
import { getDummyPasswordHash, hashPassword, verifyPassword } from './password.js';

// Always project only safe fields so passwordHash is never loaded into responses accidentally.
const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
} as const;

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === 'P2002'
  );
}

export interface AuthService {
  signup(input: SignupInput): Promise<AuthResponse>;
  login(input: LoginInput): Promise<AuthResponse>;
}

export function createAuthService(
  prisma: PrismaClient,
  jwtConfig: JwtConfig,
  bcryptRounds: number,
): AuthService {
  return {
    async signup(input: SignupInput): Promise<AuthResponse> {
      const passwordHash = await hashPassword(input.password, bcryptRounds);

      let user: PublicUser;
      try {
        // Rely on PostgreSQL's UNIQUE(email) constraint rather than check-then-insert
        // so concurrent duplicate signups cannot race past validation.
        user = await prisma.user.create({
          data: {
            email: input.email,
            passwordHash,
            name: input.name,
            // Hardcoded server-side; public signup can never assign ADMIN.
            role: 'FAN',
          },
          select: PUBLIC_USER_SELECT,
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          throw new AppError(409, 'An account with this email already exists', 'EMAIL_TAKEN');
        }
        throw err;
      }

      const token = signAuthToken(user.id, jwtConfig);
      return { token, user };
    },

    async login(input: LoginInput): Promise<AuthResponse> {
      const userRecord = await prisma.user.findUnique({
        where: { email: input.email },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          passwordHash: true,
        },
      });

      if (!userRecord) {
        // Perform a dummy bcrypt comparison so response timing resembles a real account lookup.
        const dummyHash = await getDummyPasswordHash(bcryptRounds);
        await verifyPassword(input.password, dummyHash);
        throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
      }

      const passwordMatches = await verifyPassword(input.password, userRecord.passwordHash);
      if (!passwordMatches) {
        throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
      }

      const user: PublicUser = {
        id: userRecord.id,
        email: userRecord.email,
        name: userRecord.name,
        role: userRecord.role,
      };
      const token = signAuthToken(user.id, jwtConfig);
      return { token, user };
    },
  };
}
