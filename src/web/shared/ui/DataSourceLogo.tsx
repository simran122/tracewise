import type { ReactElement } from "react";
import { siKubernetes, siMongodb, siPostgresql, siRedis } from "simple-icons";
import kubernetes from "simple-icons/icons/kubernetes.svg?url";
import mongodb from "simple-icons/icons/mongodb.svg?url";
import postgresql from "simple-icons/icons/postgresql.svg?url";
import redis from "simple-icons/icons/redis.svg?url";
import { DATA_SOURCE_LABELS, type DataSourceKind } from "../../../shared/schemas/data-source.js";
import { type Brand, BrandMark } from "./BrandLogo.js";
import { Icon } from "./Icon.js";
import type { IconName } from "./icons.js";

/** Official logos where Simple Icons has one; Coroot, servers and APIs get neutral line icons (no imitation logos). */
const LOGOS: Readonly<Record<DataSourceKind, Brand | IconName>> = {
  postgres: { title: siPostgresql.title, hex: siPostgresql.hex, url: postgresql },
  mongodb: { title: siMongodb.title, hex: siMongodb.hex, url: mongodb },
  redis: { title: siRedis.title, hex: siRedis.hex, url: redis },
  coroot: "activity",
  server: "server",
  kubernetes: { title: siKubernetes.title, hex: siKubernetes.hex, url: kubernetes },
  api: "plug",
};

export const DataSourceLogo = ({
  kind,
  size = 18,
}: {
  readonly kind: DataSourceKind;
  readonly size?: number;
}): ReactElement => {
  const logo = LOGOS[kind];
  return typeof logo === "string" ? (
    <Icon name={logo} size={size} label={DATA_SOURCE_LABELS[kind]} />
  ) : (
    <BrandMark brand={logo} size={size} />
  );
};
