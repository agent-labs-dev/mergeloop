// The network a request came from, as one caller: an IPv4 address whole, an IPv6 address by its
// /64, an IPv4 address carried in IPv6 as that IPv4 address, and anything else no address.
import { describe, expect, it } from "vitest";
import { networkOf } from "../src/network.ts";

describe("networkOf", () => {
  it("an IPv4 address is its own network, written as IPv4 writes it", () => {
    expect(networkOf("203.0.113.7")).toBe("v4:203.0.113.7");
    expect(networkOf(" 203.0.113.7 ")).toBe("v4:203.0.113.7");
    expect(networkOf("203.0.113.8")).not.toBe(networkOf("203.0.113.7"));
    expect(networkOf("0.0.0.0")).toBe("v4:0.0.0.0");
  });

  it("an IPv6 address is its /64: any interface of one network is one caller", () => {
    const one = networkOf("2001:db8:abcd:1234::1");
    expect(one).toBe("v6:2001:db8:abcd:1234/64");
    for (const same of [
      "2001:db8:abcd:1234:ffff:ffff:ffff:ffff",
      "2001:0db8:abcd:1234:0000:0000:0000:0002",
      "2001:DB8:ABCD:1234::A",
      "2001:db8:abcd:1234:1:2:3.4.5.6",
      "2001:db8:abcd:1234::1%eth0",
    ]) {
      expect([same, networkOf(same)]).toEqual([same, one]);
    }
    expect(networkOf("2001:db8:abcd:1235::1")).not.toBe(one);
    expect(networkOf("::1")).toBe("v6:0:0:0:0/64");
    expect(networkOf("fe80::1")).toBe("v6:fe80:0:0:0/64");
  });

  it("an IPv4 address carried in IPv6 is that IPv4 address", () => {
    expect(networkOf("::ffff:203.0.113.7")).toBe("v4:203.0.113.7");
    expect(networkOf("::ffff:cb00:7107")).toBe("v4:203.0.113.7");
    expect(networkOf("0:0:0:0:0:ffff:cb00:7107")).toBe("v4:203.0.113.7");
  });

  it("anything else is no address", () => {
    for (const not of [
      "",
      "unknown",
      "203.0.113",
      "203.0.113.256",
      "203.000.113.7",
      "203.0.113.7.1",
      "1::2::3",
      "12345::1",
      "2001:db8::g",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      "1:2:3:4::5:6:7:8",
      "::ffff:203.0.113.256",
      "2001:db8::1.2.3",
    ]) {
      expect([not, networkOf(not)]).toEqual([not, undefined]);
    }
  });
});
