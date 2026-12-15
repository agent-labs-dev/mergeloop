// Every history from 0 to 60 label events: the rule of later's generated cases in full.
import { ruleOfLater } from "../support/ruleOfLater.ts";

ruleOfLater(Array.from({ length: 61 }, (_, n) => n));
