import type { CSSProperties, ReactElement } from "react";
import {
  siAngular,
  siDotnet,
  siGo,
  siHtml5,
  siNodedotjs,
  siOpenjdk,
  siPhp,
  siPython,
  siReact,
  siRuby,
  siVuedotjs,
} from "simple-icons";
import angular from "simple-icons/icons/angular.svg?url";
import dotnet from "simple-icons/icons/dotnet.svg?url";
import go from "simple-icons/icons/go.svg?url";
import html5 from "simple-icons/icons/html5.svg?url";
import nodedotjs from "simple-icons/icons/nodedotjs.svg?url";
import openjdk from "simple-icons/icons/openjdk.svg?url";
import php from "simple-icons/icons/php.svg?url";
import python from "simple-icons/icons/python.svg?url";
import react from "simple-icons/icons/react.svg?url";
import ruby from "simple-icons/icons/ruby.svg?url";
import vuedotjs from "simple-icons/icons/vuedotjs.svg?url";
import type { RepoStack } from "../../../shared/schemas/project.js";
import { Icon } from "./Icon.js";

export interface Brand {
  readonly title: string;
  readonly hex: string;
  readonly url: string;
}

/** Official logos (Simple Icons, CC0) per repo stack. "other" has no brand: a neutral icon is used. */
const STACK_BRANDS: Readonly<Record<Exclude<RepoStack, "other">, Brand>> = {
  angular: { title: siAngular.title, hex: siAngular.hex, url: angular },
  react: { title: siReact.title, hex: siReact.hex, url: react },
  vue: { title: siVuedotjs.title, hex: siVuedotjs.hex, url: vuedotjs },
  node: { title: siNodedotjs.title, hex: siNodedotjs.hex, url: nodedotjs },
  python: { title: siPython.title, hex: siPython.hex, url: python },
  go: { title: siGo.title, hex: siGo.hex, url: go },
  java: { title: siOpenjdk.title, hex: siOpenjdk.hex, url: openjdk },
  php: { title: siPhp.title, hex: siPhp.hex, url: php },
  ruby: { title: siRuby.title, hex: siRuby.hex, url: ruby },
  dotnet: { title: siDotnet.title, hex: siDotnet.hex, url: dotnet },
  static: { title: siHtml5.title, hex: siHtml5.hex, url: html5 },
};

/** Relative luminance (WCAG) of a 6-digit hex colour. */
const luminance = (hex: string): number => {
  const channel = (offset: number): number => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
};

/** Near-black or near-white brand colours would vanish on one theme: those follow the text colour instead. */
const brandColor = (hex: string): string => {
  const l = luminance(hex);
  return l < 0.04 || l > 0.85 ? "currentColor" : `#${hex}`;
};

export interface BrandLogoProps {
  readonly stack: RepoStack;
  readonly size?: number;
}

/** One official logo, drawn as a mask so near-black/near-white brands follow the text colour. */
export const BrandMark = ({
  brand,
  size = 18,
}: {
  readonly brand: Brand;
  readonly size?: number;
}): ReactElement => {
  const style: CSSProperties = {
    width: size,
    height: size,
    backgroundColor: brandColor(brand.hex),
    maskImage: `url("${brand.url}")`,
    WebkitMaskImage: `url("${brand.url}")`,
  };
  return (
    <span className="icon brand-logo" style={style} role="img" aria-label={brand.title} title={brand.title} />
  );
};

export const BrandLogo = ({ stack, size = 18 }: BrandLogoProps): ReactElement =>
  stack === "other" ? (
    <Icon name="folder" size={size} label="Other stack" />
  ) : (
    <BrandMark brand={STACK_BRANDS[stack]} size={size} />
  );
