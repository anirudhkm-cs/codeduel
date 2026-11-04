import type express from "express";

/** Wrap async handlers so rejected promises reach the error middleware. */
export const wrap =
  (fn: express.RequestHandler): express.RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
