import { Link } from "@tanstack/react-router";
import { type ReactElement, useMemo, useState } from "react";
import {
  type InstalledSkill,
  type SkillCandidate,
  UPLOADED_SKILL_SOURCE,
} from "../../../shared/schemas/skills.js";
import { errorText } from "../../shared/api/http.js";
import {
  useChangeSkill,
  useCheckSkillUpdates,
  useDismissSuggestion,
  useRemoveSkill,
  useSkillCandidates,
  useSkillSuggestions,
  useSkills,
} from "../../shared/api/skills.js";
import { Button } from "../../shared/ui/Button.js";
import { InlineNote, useNote } from "../../shared/ui/InlineNote.js";
import {
  type Column,
  DataTable,
  Pagination,
  type PaginationProps,
  type SortDir,
  TableSkeleton,
} from "../../shared/ui/DataTable.js";
import { TextField } from "../../shared/ui/Field.js";
import { Icon } from "../../shared/ui/Icon.js";
import { EmptyState, PageHeader } from "../../shared/ui/Panel.js";
import { Pill } from "../../shared/ui/Pill.js";
import { Switch } from "../../shared/ui/Switch.js";
import { Tabs } from "../../shared/ui/Tabs.js";
import { agentsLabel } from "./AgentPicker.js";
import { AssignSkillDialog, ReviewSkillDialog, UpdateSkillDialog } from "./SkillDialogs.js";
import { AddSkillFileDialog } from "./AddSkillFileDialog.js";

type Tab = "installed" | "find";
const PAGE_SIZES = [10, 25, 50] as const;

interface Paged<T, K extends string> {
  readonly rows: readonly T[];
  readonly sort: { readonly key: K; readonly dir: SortDir };
  readonly onSort: (key: K) => void;
  readonly pagination: PaginationProps;
  readonly resetPage: () => void;
}

/** Sort, then one page: the lists are small enough to hold in the browser (lookup map of comparers). */
const usePaged = <T, K extends string>(
  rows: readonly T[],
  compare: Readonly<Record<K, (a: T, b: T) => number>>,
  initial: NoInfer<K>,
): Paged<T, K> => {
  const [sort, setSort] = useState<{ key: K; dir: SortDir }>({ key: initial, dir: "asc" });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZES[0]);
  const sorted = useMemo(() => {
    const ordered = [...rows].sort(compare[sort.key]);
    return sort.dir === "asc" ? ordered : ordered.reverse();
  }, [rows, compare, sort]);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages);
  return {
    rows: sorted.slice((current - 1) * pageSize, current * pageSize),
    sort,
    onSort: (key: K) => {
      setSort((s) => ({ key, dir: s.key === key && s.dir === "asc" ? "desc" : "asc" }));
    },
    pagination: {
      page: current,
      pageSize,
      total: sorted.length,
      pageSizes: PAGE_SIZES,
      onPage: setPage,
      onPageSize: (size: number) => {
        setPageSize(size);
        setPage(1);
      },
    },
    resetPage: () => {
      setPage(1);
    },
  };
};

const byText =
  <T,>(get: (row: T) => string) =>
  (a: T, b: T) =>
    get(a).localeCompare(get(b));

const NameCell = ({ name, description }: { readonly name: string; readonly description: string }) => (
  <span className="cell-stack">
    <b className="ellipsis">{name}</b>
    <span className="muted ellipsis" title={description}>
      {description}
    </span>
  </span>
);

// ---------------------------------------------------------------- installed

type InstalledSort = "name" | "source";
const INSTALLED_SORT: Readonly<Record<InstalledSort, (a: InstalledSkill, b: InstalledSkill) => number>> = {
  name: byText((s) => s.name),
  source: byText((s) => s.source),
};

const UseSwitch = ({ skill }: { readonly skill: InstalledSkill }): ReactElement => {
  const change = useChangeSkill();
  return (
    <Switch
      label={`Use ${skill.name}`}
      checked={skill.enabled}
      onChange={(enabled) => {
        change.mutate({ name: skill.name, change: { enabled } });
      }}
    />
  );
};

const RemoveButton = ({ skill }: { readonly skill: InstalledSkill }): ReactElement => {
  const remove = useRemoveSkill();
  const [confirming, setConfirming] = useState(false);
  return (
    <Button
      variant={confirming ? "danger" : "ghost"}
      size="sm"
      icon="trash-2"
      aria-label={confirming ? `Confirm removing ${skill.name}` : `Remove ${skill.name}`}
      busy={remove.isPending}
      onClick={() => {
        if (confirming) remove.mutate(skill.name);
        else setConfirming(true);
      }}
    >
      {confirming ? "Remove" : undefined}
    </Button>
  );
};

/** A GitHub repo, or "Uploaded file" for a SKILL.md you added yourself. */
const sourceLabel = (source: string): string => (source === UPLOADED_SKILL_SOURCE ? "Uploaded file" : source);

const Installed = ({ onFind }: { readonly onFind: () => void }): ReactElement => {
  const skills = useSkills();
  const check = useCheckSkillUpdates();
  // The check's result, next to its button for a few seconds; sources it couldn't ask stay listed below.
  const [checkNote, setCheckNote] = useNote();
  const [unreachable, setUnreachable] = useState<readonly string[]>([]);
  const [assigning, setAssigning] = useState<InstalledSkill | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const paged = usePaged(skills.data ?? [], INSTALLED_SORT, "name");
  const columns: Column<InstalledSkill, InstalledSort>[] = [
    {
      key: "name",
      header: "Skill",
      sort: "name",
      render: (s) => <NameCell name={s.name} description={s.description} />,
    },
    {
      key: "source",
      header: "Pinned version",
      sort: "source",
      width: "24%",
      render: (s) => (
        <span className="mono ellipsis" title={`${sourceLabel(s.source)} · ${s.commitSha}`}>
          {sourceLabel(s.source)}@{s.commitSha.slice(0, 7)}
        </span>
      ),
    },
    {
      key: "agents",
      header: "Agents",
      width: "15%",
      render: (s) => (
        <Button
          size="sm"
          variant="quiet"
          onClick={() => {
            setAssigning(s);
          }}
        >
          {agentsLabel(s.agents)}
        </Button>
      ),
    },
    {
      key: "state",
      header: "Notes",
      width: "16%",
      render: (s) => (
        <span className="row">
          {s.hasScripts ? <Pill tone="warn">scripts</Pill> : null}
          {s.update ? (
            <Button
              size="sm"
              variant="primary"
              icon="refresh-cw"
              onClick={() => {
                setUpdating(s.name);
              }}
            >
              Update
            </Button>
          ) : null}
        </span>
      ),
    },
    { key: "use", header: "Use", width: "70px", render: (s) => <UseSwitch skill={s} /> },
    { key: "remove", header: "Remove", width: "100px", render: (s) => <RemoveButton skill={s} /> },
  ];
  const addFile = (
    <Button
      size="sm"
      variant="quiet"
      icon="file-text"
      onClick={() => {
        setAdding(true);
      }}
    >
      Add SKILL.md
    </Button>
  );
  const dialog = (
    <AddSkillFileDialog
      open={adding}
      onClose={() => {
        setAdding(false);
      }}
    />
  );
  if (skills.isPending) return <TableSkeleton caption="Installed skills" columns={columns} />;
  if ((skills.data ?? []).length === 0) {
    return (
      <>
        <EmptyState
          fill
          title="No skills yet"
          art={<Icon name="puzzle" size={34} />}
          action={
            <span className="row">
              <Button variant="primary" icon="search" onClick={onFind}>
                Find skills
              </Button>
              {addFile}
            </span>
          }
        >
          Find one in your sources, or add your own SKILL.md.
        </EmptyState>
        {dialog}
      </>
    );
  }
  return (
    <section className="skills-table" aria-label="Installed skills">
      <div className="row skills-toolbar">
        <span className="grow" />
        {addFile}
        <InlineNote note={checkNote} />
        <Button
          size="sm"
          variant="quiet"
          icon="refresh-cw"
          busy={check.isPending}
          onClick={() => {
            setCheckNote(null);
            check.mutate(undefined, {
              onSuccess: ({ skills, problems }) => {
                setUnreachable(problems);
                const waiting = skills.filter((s) => s.update).length;
                if (problems.length > 0 && waiting === 0) return;
                setCheckNote({
                  tone: "ok",
                  text:
                    waiting === 0
                      ? "Up to date"
                      : `${String(waiting)} ${waiting === 1 ? "update" : "updates"} available`,
                });
              },
            });
          }}
        >
          Check for updates
        </Button>
      </div>
      {check.error ? <p className="field-error">{errorText(check.error)}</p> : null}
      {unreachable.map((problem) => (
        <p key={problem} className="field-error">
          Couldn&apos;t check {problem}
        </p>
      ))}
      <DataTable
        caption="Installed skills"
        columns={columns}
        rows={paged.rows}
        rowKey={(s) => s.name}
        sort={paged.sort}
        onSort={paged.onSort}
        fill
      />
      <Pagination {...paged.pagination} />
      <AssignSkillDialog
        skill={assigning}
        onClose={() => {
          setAssigning(null);
        }}
      />
      <UpdateSkillDialog
        name={updating}
        onClose={() => {
          setUpdating(null);
        }}
      />
      {dialog}
    </section>
  );
};

// ---------------------------------------------------------------- find

type FindSort = "name" | "source" | "stars";
const FIND_SORT: Readonly<Record<FindSort, (a: SkillCandidate, b: SkillCandidate) => number>> = {
  name: byText((c) => c.name),
  source: byText((c) => c.source),
  stars: (a, b) => (a.stars ?? 0) - (b.stars ?? 0),
};

/** Every word must appear in the name or description (filtered in the browser, so typing is instant). */
const matches = (candidate: SkillCandidate, words: readonly string[]): boolean => {
  const text = `${candidate.name} ${candidate.description}`.toLowerCase();
  return words.every((word) => text.includes(word));
};

const Suggestions = ({ onSearch }: { readonly onSearch: (query: string) => void }): ReactElement | null => {
  const suggestions = useSkillSuggestions();
  const dismiss = useDismissSuggestion();
  const list = suggestions.data ?? [];
  if (list.length === 0) return null;
  return (
    <ul className="skill-suggestions" aria-label="Asked for by agents">
      {list.map((s) => (
        <li key={s.id} className="row">
          <Icon name="lightbulb" size={15} />
          <span className="grow ellipsis" title={s.reason}>
            <b>{s.query}</b> <span className="muted">— {s.reason}</span>
          </span>
          <Link to="/runs/$runId" params={{ runId: s.runId }} search={{ tab: "conversation" }}>
            Run
          </Link>
          <Button
            size="sm"
            variant="quiet"
            icon="search"
            onClick={() => {
              onSearch(s.query);
            }}
          >
            Search
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="x"
            aria-label={`Dismiss ${s.query}`}
            onClick={() => {
              dismiss.mutate(s.id);
            }}
          />
        </li>
      ))}
    </ul>
  );
};

const Find = ({
  query,
  onQuery,
}: {
  readonly query: string;
  readonly onQuery: (query: string) => void;
}): ReactElement => {
  const candidates = useSkillCandidates();
  const [reviewing, setReviewing] = useState<string | null>(null);
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const all = candidates.data?.candidates;
  const filtered = useMemo(() => (all ?? []).filter((c) => matches(c, words)), [all, words]);
  const paged = usePaged(filtered, FIND_SORT, "name");
  const columns: Column<SkillCandidate, FindSort>[] = [
    {
      key: "name",
      header: "Skill",
      sort: "name",
      render: (c) => <NameCell name={c.name} description={c.description} />,
    },
    {
      key: "source",
      header: "Source",
      sort: "source",
      width: "22%",
      render: (c) => <span className="mono ellipsis">{c.source}</span>,
    },
    {
      key: "stars",
      header: "Stars",
      sort: "stars",
      width: "90px",
      render: (c) => (c.stars === null ? "—" : c.stars.toLocaleString()),
    },
    {
      key: "action",
      header: "Action",
      width: "190px",
      render: (c) => (
        <span className="row">
          {c.installed ? <Pill tone="ok">Installed</Pill> : null}
          <Button
            size="sm"
            variant={c.installed ? "quiet" : "default"}
            onClick={() => {
              setReviewing(c.id);
            }}
          >
            Review
          </Button>
        </span>
      ),
    },
  ];
  return (
    <section className="skills-table" aria-label="Find skills">
      <Suggestions onSearch={onQuery} />
      <TextField
        label="Search your skill sources"
        placeholder="e.g. root cause, flaky tests, memory leak"
        value={query}
        autoComplete="off"
        onChange={(event) => {
          onQuery(event.target.value);
          paged.resetPage();
        }}
      />
      {candidates.error ? <p className="field-error">{errorText(candidates.error)}</p> : null}
      {(candidates.data?.problems ?? []).map((problem) => (
        <p key={problem} className="field-error">
          {problem}
        </p>
      ))}
      {candidates.isPending ? (
        <TableSkeleton caption="Skills in your sources" columns={columns} />
      ) : filtered.length === 0 ? (
        <EmptyState fill title="No skills match" art={<Icon name="search" size={34} />}>
          Try other words, or add sources in Settings.
        </EmptyState>
      ) : (
        <>
          <DataTable
            caption="Skills in your sources"
            columns={columns}
            rows={paged.rows}
            rowKey={(c) => c.id}
            sort={paged.sort}
            onSort={paged.onSort}
            fill
          />
          <Pagination {...paged.pagination} />
        </>
      )}
      <ReviewSkillDialog
        id={reviewing}
        onClose={() => {
          setReviewing(null);
        }}
      />
    </section>
  );
};

/** Skills (PLAN §10c): reviewed, pinned to a commit, and given to the agents you choose. */
export const SkillsPage = (): ReactElement => {
  const [tab, setTab] = useState<Tab>("installed");
  const [query, setQuery] = useState("");
  return (
    <>
      <PageHeader title="Skills" subtitle="Debugging skills you reviewed, for the agents you pick." />
      <Tabs<Tab>
        label="Skills"
        items={[
          { value: "installed", label: "Installed" },
          { value: "find", label: "Find" },
        ]}
        value={tab}
        onChange={setTab}
      >
        <div className="page-body">
          {tab === "installed" ? (
            <Installed
              onFind={() => {
                setTab("find");
              }}
            />
          ) : (
            <Find query={query} onQuery={setQuery} />
          )}
        </div>
      </Tabs>
    </>
  );
};
