import { httpBasic, localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

// `eve dev` accepts callers on this machine. A built server (`eve start`)
// accepts HTTP Basic as user "example" when EVE_EXAMPLE_PASSWORD is set.
const password = process.env.EVE_EXAMPLE_PASSWORD;

export default eveChannel({
  auth: [...(password ? [httpBasic({ username: "example", password })] : []), localDev()],
});
