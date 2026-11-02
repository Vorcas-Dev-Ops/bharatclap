declare global {
  namespace Express {
    interface Request {
      user?: any;
      provider?: any;
    }
  }
}

export {};
