import { toast as sonner } from "sonner";

// Thin wrapper over sonner: each toast's id is its message, so firing the *same* toast
// again replaces the existing one instead of stacking a duplicate, while a *different*
// message gets a different id and stacks normally. Call sites use `toast.success/error`
// exactly as before — just import from here instead of "sonner".
//
// `loading(message, id)` shows a toast for an action still out; its result, fired with the same
// `id`, replaces it (lane 71787, finding 12: a track menu's action showed nothing until it
// answered). The id is then the result's message, so repeats still collapse into one.
export const toast = {
  success: (message: string, id: string = message) => sonner.success(message, { id }),
  error: (message: string, id: string = message) => sonner.error(message, { id }),
  message: (message: string, id: string = message) => sonner.message(message, { id }),
  loading: (message: string, id: string) => sonner.loading(message, { id }),
};
