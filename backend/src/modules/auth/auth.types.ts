import type { Role } from '../../generated/prisma/client.js';

/** Safe user payload exposed through API responses and attached to req.user. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface AuthResponse {
  token: string;
  user: PublicUser;
}

export interface SignupInput {
  email: string;
  password: string;
  name: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface VerifiedToken {
  sub: string;
  iat: number;
  exp: number;
}
