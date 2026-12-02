import { z } from "zod";
export const PASSWORD_MIN_LENGTH=10;
export const PASSWORD_MAX_LENGTH=128;
export const passwordSchema=z.string({message:"v.required"})
  .min(PASSWORD_MIN_LENGTH,{message:"v.password"}).max(PASSWORD_MAX_LENGTH,{message:"v.tooLong"})
  .regex(/[A-Za-z]/,{message:"v.password"}).regex(/\d/,{message:"v.password"});
