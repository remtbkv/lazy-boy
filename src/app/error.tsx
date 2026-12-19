"use client";

// The root error boundary: the (app) boundary's page, one segment up. An error.js does not wrap
// the layout of its own segment, so a throw from the (app) layout's gate (requirePageUser's
// RetryableAuthError when the identity read fails) went past (app)/error.tsx to Next's built-in
// "This page couldn't load", skipping its one guarded reload, its js-error beacon and its copy
// (lane 71787, finding 4; node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md).
// Here it wraps every nested layout, the (app) one included.
export { default } from "./(app)/error";
