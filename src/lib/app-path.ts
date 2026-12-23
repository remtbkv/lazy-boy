// `/` serves Home through next.config's rewrite (lane 71782's C7), and the address bar keeps `/`,
// so usePathname() answers `/` there. Code that keys on the route (the chrome's tabs, the
// metrics page key) reads it through this, so `/` counts as /home.
export function appPath(pathname: string): string {
  return pathname === "/" ? "/home" : pathname;
}
