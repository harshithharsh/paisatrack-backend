import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { OWNER_ID, type UserRepository } from '../repositories/types.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by the login guard: whose request this is. */
      userId?: number;
      /** Set by the login guard: that user's data, and nobody else's. */
      userRepo?: UserRepository;
    }
  }
}

/** The signed-in user's repository. Routes get their data only through this, so they cannot reach another user's. */
export function repoOf(req: Request): UserRepository {
  if (!req.userRepo) throw new Error('This route needs a signed-in user');
  return req.userRepo;
}

export const isOwner = (req: Request) => req.userId === OWNER_ID;

/** For the INDmoney and Upstox routes: only the owner's account may use them. */
export const ownerOnly: RequestHandler = (req, res, next) => {
  if (isOwner(req)) return next();
  res.status(403).json({ error: { code: 'owner_only', message: 'Upstox is linked for the owner’s account only. You can connect your own INDmoney account in Settings, or add investments and debts by hand.' } });
};

type UserHandler = (req: Request, res: Response, repo: UserRepository) => Promise<unknown>;
/** Wraps a route handler, handing it the signed-in user's repository and passing errors on. */
export const userRoute = (fn: UserHandler) => (req: Request, res: Response, next: NextFunction) => {
  try {
    fn(req, res, repoOf(req)).catch(next);
  } catch (err) {
    next(err);
  }
};
