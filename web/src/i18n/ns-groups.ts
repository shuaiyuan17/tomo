import { registerNamespace } from "./index.js";
import { groups as enGroups } from "./catalogs/en/groups.js";
import { groups as zhGroups } from "./catalogs/zh-Hans/groups.js";

registerNamespace("groups", enGroups, zhGroups);
