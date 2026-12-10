import { NextResponse, type NextRequest } from "next/server";
import { hasSessionCookie, redirectWith, withSession } from "@/lib/supabase/proxy";
import { MIRROR_PREFIX, mirrorPath, mirrorTarget } from "@/lib/mirror";
import { TARGET_HEADER } from "@/lib/target-header";
import { isGuest } from "@/lib/user";

/** Pantallas de la app: exigen sesión. */
const APP_PATHS = new Set(["/", "/cuenta", "/invitaciones", "/avisos"]);

/**
 * Y sus ramas: /proyectos/<slug> y su espacio de trabajo. Va por prefijo porque
 * el slug no se conoce de antemano.
 *
 * Todo lo que caiga aquí deja de estar disponible para el sitio proxiado, que
 * comparte origen con la app: si el sitio revisado tuviera una ruta /proyectos,
 * la serviríamos nosotros. Por eso el prefijo es uno solo y con nombre propio.
 */
const APP_PREFIXES = ["/proyectos"];

function isAppPath(pathname: string): boolean {
  if (APP_PATHS.has(pathname)) return true;
  return APP_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** Rutas que se sirven sin sesión, porque son las que sirven para conseguirla. */
const LOGIN_PATH = "/login";
const AUTH_PREFIX = "/auth/";

/**
 * Y el enlace de invitado, que es la tercera: se abre sin cuenta y sin sesión, y
 * es donde se consigue una (`app/invitado/actions.ts`). Como /proyectos, es un
 * prefijo con nombre propio que se le quita al sitio revisado: lo que caiga aquí
 * lo servimos nosotros.
 */
const GUEST_PREFIX = "/invitado";

/** Peticiones ajenas a todo esto, que no deben acabar en el proxy ni en el login. */
const PUBLIC_PATHS = new Set(["/favicon.ico"]);

/**
 * Lo nuestro que se sirve desde `public/`: el logotipo sale en el login, o sea
 * antes de que haya sesión, y sin esto se contestaría con el 401 de más abajo.
 *
 * Va bajo un prefijo con nombre propio y no suelto en la raíz por lo mismo que
 * /proyectos: cada ruta que reclamamos se la quitamos al sitio revisado, y
 * /logo.svg lo tiene medio internet. Servirle nuestra marca a quien pide la suya
 * sería un fallo difícil de ver y fácil de creerse.
 */
const OWN_ASSET_PREFIX = "/marca/";

function isOwnAsset(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || pathname.startsWith(OWN_ASSET_PREFIX);
}

/**
 * Encamina al proxy todo lo que pide el sitio revisado.
 *
 * Lo normal llega bajo la ruta calcada (`/_sitio/https/ejemplo.com/…`), que lleva
 * el destino escrito: es la forma de que las URLs que el sitio resuelve por su
 * cuenta —imports relativos dentro de su JavaScript— caigan donde deben.
 *
 * Queda fuera lo que ese JavaScript construye como ruta absoluta de la raíz
 * (`/assets/logo.png` dentro de un bundle de Vite, llamadas a su propia API…),
 * que pierde el prefijo. Para eso está la cookie que deja /api/proxy: el Referer
 * no sirve porque los routers de SPA cambian la URL del documento con pushState.
 *
 * Aquí se guarda además la puerta de entrada: sin sesión no se sirve ni la app ni
 * el proxy, que si no sería un relé abierto para cualquiera que sepa la URL.
 */
export default async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (isOwnAsset(pathname)) return NextResponse.next();

  // Un documento que se carga dentro de un iframe fuera de la ruta calcada es el
  // sitio revisado recargándose: el anotador le cambia la dirección a la del
  // original (/_sitio/https/host/ruta → /ruta) para que su router la entienda, y
  // "volver a cargar marco" pide esa dirección en nuestro origen. Si es / o
  // /proyectos, sin esto se abriría Frame It dentro de su propia vista previa.
  // La app solo embebe rutas calcadas (SitePreview), así que nada nuestro llega
  // aquí. Se devuelve a la ruta calcada, que vuelve a llevar el destino escrito.
  if (
    request.headers.get("sec-fetch-dest") === "iframe" &&
    !pathname.startsWith(`${MIRROR_PREFIX}/`) &&
    !pathname.startsWith("/api/")
  ) {
    const absolute = cookieTarget(request);
    if (absolute) {
      return NextResponse.redirect(new URL(mirrorPath(absolute), request.url), {
        headers: { "cache-control": "no-store" },
      });
    }
  }

  // El acceso y la vuelta del correo de confirmación: sin sesión, pero refrescando
  // cookies, que es donde se materializa la que acaba de crearse.
  //
  // De aquí se echa a quien ya tiene cuenta, y solo a ese. Un invitado también
  // trae sesión y no tiene cuenta: echarlo era encerrarlo —el acceso lo mandaba
  // a la raíz, la raíz lo mandaba a su proyecto, y no había forma de llegar al
  // formulario de alta desde ninguna dirección que escribiera—. Aquí es donde se
  // queda con lo que lleva comentado (`lib/account.ts`), así que es justo la
  // pantalla que no se le puede cerrar.
  if (pathname === LOGIN_PATH || pathname.startsWith(AUTH_PREFIX)) {
    const { user, response } = await withSession(request);
    if (user && !isGuest(user) && pathname === LOGIN_PATH) {
      return redirectWith(request, "/", response);
    }
    return response;
  }

  // El enlace de invitado, igual pero sin la redirección: a quien ya tiene
  // sesión no se le echa de aquí —entra por el mismo botón, con su propio
  // nombre— y la pantalla necesita saber si la tiene para decírselo.
  if (pathname === GUEST_PREFIX || pathname.startsWith(`${GUEST_PREFIX}/`)) {
    const { response } = await withSession(request);
    return response;
  }

  if (isAppPath(pathname)) {
    const { user, response } = await withSession(request);
    if (user) return response;
    const next = encodeURIComponent(pathname + search);
    return redirectWith(request, `${LOGIN_PATH}?next=${next}`, response);
  }

  // De aquí abajo todo es tráfico del sitio proxiado. La comprobación es por
  // presencia de cookie, no contra Supabase: esto corre en cada imagen y cada
  // fetch de la página servida, y un viaje de red por recurso sería inaceptable.
  if (!hasSessionCookie(request)) {
    return new NextResponse("Frame It: hace falta iniciar sesión.", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // Lo nuestro que vive bajo /api: el proxy del sitio, las miniaturas de la
  // rejilla y las caras del equipo. Sin esto, la cookie de destino las
  // reconduciría al sitio revisado —que es justo lo que hace la regla de abajo—
  // y se pedirían a su servidor.
  if (
    pathname.startsWith("/api/proxy") ||
    pathname.startsWith("/api/thumb") ||
    pathname.startsWith("/api/avatar")
  ) {
    return NextResponse.next();
  }

  // El camino principal: el documento del sitio y todo lo que resuelva por su
  // cuenta viven bajo la ruta calcada, que ya lleva escrito a qué sitio pertenecen.
  if (pathname.startsWith(`${MIRROR_PREFIX}/`)) {
    const absolute = mirrorTarget(pathname, search);
    // Sin destino legible no hay a dónde ir: mejor el 404 de la app que acabar en
    // el sitio de la cookie, que puede ser otro distinto.
    return absolute ? toProxy(request, absolute) : NextResponse.next();
  }

  // Lo que se sale del prefijo: rutas absolutas que el JavaScript del sitio pide en
  // ejecución (`/api/datos`, `/assets/logo.png`) y que aterrizan en nuestra raíz.
  // Para esas queda la cookie, que es lo único que recuerda cuál era el sitio.
  const absolute = cookieTarget(request);
  return absolute ? toProxy(request, absolute) : NextResponse.next();
}

/**
 * La URL del sitio revisado a la que corresponde esta petición, según la cookie
 * que deja /api/proxy. Null si no hay cookie o no forma una URL válida.
 */
function cookieTarget(request: NextRequest): string | null {
  const target = request.cookies.get("mk_target")?.value;
  if (!target) return null;
  const { pathname, search } = request.nextUrl;
  try {
    return new URL(pathname + search, decodeURIComponent(target)).toString();
  } catch {
    return null;
  }
}

/**
 * Encamina la petición al route handler del proxy.
 *
 * El destino viaja en una cabecera de la petición, no solo en la query: tras un
 * rewrite el route handler sigue leyendo la URL original, donde ese `?url=` no
 * existe. La query se mantiene porque es la forma en que se le llama de fuera.
 */
function toProxy(request: NextRequest, absolute: string) {
  const headers = new Headers(request.headers);
  headers.set(TARGET_HEADER, absolute);

  const rewritten = new URL("/api/proxy", request.url);
  rewritten.searchParams.set("url", absolute);
  return NextResponse.rewrite(rewritten, { request: { headers } });
}

export const config = {
  // `_next/hmr` es nuestro websocket de recarga en caliente: reconducirlo al sitio
  // proxiado lo rompe en cuanto hay una cookie de destino puesta.
  matcher: ["/((?!_next/static|_next/image|_next/hmr|_next/webpack-hmr).*)"],
};
