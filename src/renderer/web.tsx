// The pages of a Deployer server.
import "@fontsource-variable/archivo/wdth.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { CrashScreen } from "./crash";
import { createHttpApi } from "./http-api";
import { Gate } from "./screens/people";

const { api, admin, signOut } = createHttpApi();
// From a link that an AI tool gave out. Taken out of the address, so that loading the page again does not lead back.
const wanted = new URLSearchParams(location.search).get("deployment");
if (wanted !== null) history.replaceState(null, "", "/");
const reload = (): void => location.reload();
createRoot(document.getElementById("root")!).render(
  <CrashScreen>
    <Gate admin={admin} signOut={signOut}>{(me) => <App api={api} server={{ admin, me, signOut, reload }} initialRoute={wanted === null ? undefined : { at: "open", id: wanted }} />}</Gate>
  </CrashScreen>,
);
