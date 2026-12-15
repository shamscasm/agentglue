import { createFakeStore } from "./fakeStore.js";
import { storeConformance } from "./storeConformance.js";

storeConformance("fake", () => createFakeStore());
