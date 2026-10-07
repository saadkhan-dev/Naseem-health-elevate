import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Merge className-style values with `clsx` (falsy-safe, supports objects and
 * arrays) and de-duplicate Tailwind conflicts with `tailwind-merge`, so the
 * last conditional class wins. Use everywhere a component composes classes
 * (keeps e.g. `bg-red-500` from both base and variant args).
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
