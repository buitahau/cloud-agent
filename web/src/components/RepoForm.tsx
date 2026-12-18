import { Alert, App, Button, Checkbox, Collapse, Form, Input, InputNumber, Modal, Select, Tooltip } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useCreateRepo, useSummary, useUpdateRepo } from '../api/queries';
import { ApiError } from '../api/client';
import type { RepoKind, RepoStatus } from '../api/types';
import {
  clonePatch, createBody, customPathPatch, customPathPlaceholder, defaultWorkspacePath, descriptionProblem, hasCredentials, httpsOrigin, inPlacePatch, isAbsPath, MAX_DESCRIPTION_LENGTH,
  MAX_TOKEN_LENGTH, REPO_ID_RE, RESERVED_REPO_IDS, RUN_LIMITS, runLimitProblem, splitProblems, statusFileProblem, TOKEN_BAD, tokenHint, tokenRequirement, tokenWillDrop,
  urlKind, workspaceLabel, type MetaValues,
} from '../lib/repoRules';
import { MonoPart } from './CustomPathInfo';
import { ApiErrorAlert } from './QueryError';

const enc = encodeURIComponent;
type Values = MetaValues & { id?: string; url: string; defaultBranch: string; sshKeyPath?: string; token?: string; useDefaultWorkspace?: boolean; sourcePath?: string; workspacePath?: string };

const urlRules = [
  { required: true, whitespace: true, message: 'Enter the git URL' },
  {
    validator: (_: unknown, raw?: string) => {
      const v = (raw ?? '').trim();
      if (!v) return Promise.resolve();
      if (/^http:\/\//i.test(v)) return Promise.reject(new Error('Plain http:// is not allowed; use https://'));
      if (hasCredentials(v)) return Promise.reject(new Error('Don’t put credentials in the URL; use the token field'));
      return urlKind(v) ? Promise.resolve() : Promise.reject(new Error('Use https://…, ssh://…, user@host:path, or an absolute path'));
    },
  },
];

export const tokenRules = (required: boolean) => [
  { required, message: 'A token is required for this URL' },
  {
    validator: (_: unknown, v?: string) =>
      !v ? Promise.resolve()
      : v.length > MAX_TOKEN_LENGTH ? Promise.reject(new Error(`At most ${MAX_TOKEN_LENGTH} characters`))
      : TOKEN_BAD.test(v) ? Promise.reject(new Error('Token must not contain spaces or line breaks'))
      : Promise.resolve(),
  },
];

const KIND_TEXT: Record<RepoKind, string> = {
  https: 'https · uses a token',
  ssh: 'ssh · uses a key file on the server',
  local: 'Clone from a local path · needs ALLOW_LOCAL_REPOS=true',
};

function UrlField({ kind }: { kind: RepoKind | null }) {
  return (
    <Form.Item name="url" label="Git URL" rules={urlRules} extra={kind ? `Detected: ${KIND_TEXT[kind]}` : undefined}>
      <Input className="mono" autoComplete="off" spellCheck={false} placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git" />
    </Form.Item>
  );
}

const SOURCE_FIXED_TOOLTIP = "The source location can't be changed after the repo is added. Delete and add the repo again to switch.";
const DEFAULT_WS_LABEL = 'Use default workspace';
const PATH_LABEL = 'Source folder on the server';

const pathRules = [
  { required: true, whitespace: true, message: 'Enter the folder path' },
  {
    validator: (_: unknown, raw?: string) => {
      const v = (raw ?? '').trim();
      return !v || isAbsPath(v) ? Promise.resolve() : Promise.reject(new Error('The path must be an absolute path (start with /)'));
    },
  },
];

/** Server `problems` of a rejected write, to show on the path field. */
const problemsOf = (e: unknown) => (e instanceof ApiError ? (e.problems.length ? e.problems : [e.message]) : []);

/** A 400 whose problems are about the folder (metadata problems stay in the general alert). */
const isPathError = (e: unknown) => e instanceof ApiError && e.status === 400 && e.problems.length > 0
  && !e.problems.some((p) => /^(projectType|description|statusFile|jobTimeoutSeconds|idleTimeoutSeconds|maxTurns) /.test(p));

/** Custom folder forms: folder problems (HTTP 400) go on the folder box; other problems and errors stay in the general alert. */
function routeFolderError(err: Error | null, custom: boolean) {
  const split = custom && err instanceof ApiError && err.status === 400 ? splitProblems(err.problems) : null;
  const pathProblems = split?.path ?? [];
  const otherError = !pathProblems.length ? err
    : split?.other.length ? new ApiError(400, split.other.join('; '), split.other) : null;
  return { pathProblems, otherError };
}

/** Server problems shown on a path field, overriding its client rules until the value changes. */
const serverErrorProps = (problems: string[]) => (problems.length ? { validateStatus: 'error' as const, help: problems.join(' · ') } : {});

/** Folder of a legacy in-place project (edit form only). */
function SourcePathField({ roots, serverError }: { roots: string[]; serverError: string[] }) {
  return (
    <Form.Item name="sourcePath" label={PATH_LABEL} rules={pathRules} {...serverErrorProps(serverError)}
      extra={`Allowed roots: ${roots.join(', ') || 'none'}`}>
      <Input className="mono" autoComplete="off" spellCheck={false} placeholder={`${roots[0] ?? '/srv/projects'}/my-project`} />
    </Form.Item>
  );
}

/** Custom clone folder; the create form focuses it on mount, i.e. when the user unticks the checkbox. */
function WorkspacePathField({ id, serverError, autoFocus }: { id: string; serverError: string[]; autoFocus?: boolean }) {
  return (
    <Form.Item name="workspacePath" label={PATH_LABEL} rules={pathRules} {...serverErrorProps(serverError)}
      extra="Absolute path on the server (inside the container in Docker). An existing clone of this repo is reused; a missing or empty folder is cloned into.">
      <Input className="mono" autoComplete="off" spellCheck={false} autoFocus={autoFocus} placeholder={customPathPlaceholder(id)} />
    </Form.Item>
  );
}

/**
 * "Use default workspace" and the folder box. Ticked: a disabled preview of the clone folder, never submitted.
 * Unticked: `customField`, the editable folder field.
 */
function SourceLocation({ useDefault, readOnly, defaultPath, customField, disabledReason }: {
  useDefault: boolean; readOnly?: boolean; defaultPath: string; customField?: React.ReactNode; disabledReason?: string;
}) {
  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <Tooltip title={disabledReason}>
          <span style={{ display: 'inline-block' }}>
            <Form.Item name="useDefaultWorkspace" valuePropName="checked" noStyle>
              {/* undefined (not false) keeps the form-wide disabled state while saving */}
              <Checkbox disabled={readOnly || undefined}>{DEFAULT_WS_LABEL}</Checkbox>
            </Form.Item>
          </span>
        </Tooltip>
      </div>
      {useDefault ? (
        <Form.Item label={PATH_LABEL} extra="The repo is cloned here; the folder is reset and cleaned before every job.">
          <Input className="mono" disabled value={defaultPath} aria-label={PATH_LABEL} />
        </Form.Item>
      ) : customField}
    </>
  );
}

function CustomPathWarning() {
  return (
    <Alert type="warning" showIcon style={{ marginBottom: 16 }}
      title={<>Before every job this folder is reset to the latest pushed commit of the branch: unpushed local commits on that branch, uncommitted changes and untracked files (including ignored files, except <span className="mono">node_modules</span>, <span className="mono">.env</span> and <span className="mono">.env.*</span>) are lost. Each job also checks out the job's branch, so the folder does not stay on the branch you had checked out. Deleting the repo leaves the folder on disk.</>} />
  );
}

function InPlaceWarning({ mode }: { mode: string | null | undefined }) {
  return (
    <Alert type="warning" showIcon style={{ marginBottom: 16 }}
      title={`Claude runs with ${mode ?? 'the configured permission mode'} directly on these files. Nothing is reset or cleaned. Uncommitted changes are visible to it and may be modified. Do not run \`claude\` by hand in this folder while a job or an open request is active; the service only resumes sessions it started.`} />
  );
}

function BranchField() {
  return (
    <Form.Item name="defaultBranch" label="Default branch" rules={[{ required: true, whitespace: true, message: 'Enter a branch' }]}
      extra="Used when a job doesn’t name a branch.">
      <Input className="mono" autoComplete="off" spellCheck={false} placeholder="main" />
    </Form.Item>
  );
}

function SshKeyField() {
  return (
    <Form.Item name="sshKeyPath" label="SSH key path" rules={[
      { required: true, whitespace: true, message: 'ssh repos need their own key file' },
      { pattern: /^\//, message: 'Must be an absolute path on the server' },
    ]} extra="Absolute path of the private key on the server (inside SSH_KEYS_DIR when set), e.g. /run/ssh-keys/id_ed25519_api">
      <Input className="mono" autoComplete="off" spellCheck={false} placeholder="/run/ssh-keys/id_ed25519_repo" />
    </Form.Item>
  );
}

function TokenField({ required, label, extra }: { required: boolean; label: string; extra: React.ReactNode }) {
  return (
    <Form.Item name="token" label={label} rules={tokenRules(required)} extra={extra}>
      <Input.Password autoComplete="new-password" spellCheck={false} placeholder={required ? 'Paste the access token' : 'Leave empty to keep the current token'} />
    </Form.Item>
  );
}

const ruleOf = (problem: (v: string) => string | null) => [
  {
    validator: (_: unknown, v?: string) => {
      const p = problem(v ?? '');
      return p ? Promise.reject(new Error(p)) : Promise.resolve();
    },
  },
];

function MetaFields() {
  const summary = useSummary();
  const [open, setOpen] = useState(false);
  const globals = summary.data?.run_limits;
  const globalOf = { jobTimeoutSeconds: globals?.job_timeout_seconds, idleTimeoutSeconds: globals?.idle_timeout_seconds, maxTurns: globals?.max_turns };
  return (
    <>
      <Form.Item name="projectType" label="Project type">
        <Select options={[{ value: 'dev', label: 'Development' }, { value: 'deploy', label: 'Deployment' }]} />
      </Form.Item>
      <Form.Item name="description" label="Description" rules={ruleOf(descriptionProblem)} extra="Helps the chat assistant recognise this project.">
        <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} count={{ show: true, max: MAX_DESCRIPTION_LENGTH }} />
      </Form.Item>
      <Form.Item name="statusFile" label="Status file" rules={ruleOf(statusFileProblem)} extra="Relative path, e.g. STATUS.md">
        <Input className="mono" autoComplete="off" spellCheck={false} placeholder="STATUS.md" />
      </Form.Item>
      <Collapse ghost size="small" style={{ marginBottom: 16 }} activeKey={open ? ['limits'] : []} onChange={(keys) => setOpen(keys.length > 0)} items={[{
        key: 'limits',
        label: 'Run limits',
        forceRender: true,
        children: (
          <>
            {RUN_LIMITS.map(([key, , label, min, max]) => (
              <Form.Item key={key} name={key} label={label} rules={[{ validator: (_: unknown, v?: number | null) => {
                const p = runLimitProblem(v, min, max);
                if (!p) return Promise.resolve();
                setOpen(true); // show the message even when the panel was collapsed
                return Promise.reject(new Error(p));
              } }]}
              extra={key === 'maxTurns' ? '0 = no limit. Empty = the global value.' : key === 'idleTimeoutSeconds' ? '0 = off. Empty = the global value; must not exceed the hard cap.' : 'Empty = the global value.'}>
                <InputNumber style={{ width: 200 }} precision={0} placeholder={globalOf[key] === undefined ? 'global' : String(globalOf[key])} />
              </Form.Item>
            ))}
          </>
        ),
      }]} />
    </>
  );
}

const metaInitial = (r: RepoStatus): MetaValues =>
  ({ projectType: r.project_type, description: r.description ?? '', statusFile: r.status_file ?? '',
    jobTimeoutSeconds: r.job_timeout_seconds ?? null, idleTimeoutSeconds: r.idle_timeout_seconds ?? null, maxTurns: r.max_turns ?? null });

export function FormActions({ pending, okText, onCancel }: { pending: boolean; okText: string; onCancel: () => void }) {
  return (
    <div className="form-actions">
      <Button onClick={onCancel}>Cancel</Button>
      <Button type="primary" htmlType="submit" loading={pending}>{okText}</Button>
    </div>
  );
}

type ModalProps = ({ mode: 'create' } | { mode: 'edit'; repo: RepoStatus }) & { open: boolean; onClose: () => void };

/** Create/edit dialog. The form body (and its token-bearing mutation) unmounts on close. */
export function RepoFormModal(props: ModalProps) {
  const { open, onClose } = props;
  return (
    <Modal open={open} title={props.mode === 'create' ? 'Add repository' : `Edit ${props.repo.id}`} footer={null}
      destroyOnHidden maskClosable={false} width={560} onCancel={onClose}>
      {props.mode === 'create' ? <CreateForm onDone={onClose} />
        : props.repo.workspace_path ? <CustomPathEditForm repo={props.repo} onDone={onClose} />
        : props.repo.in_place ? <InPlaceEditForm repo={props.repo} onDone={onClose} />
        : <EditForm repo={props.repo} onDone={onClose} />}
    </Modal>
  );
}

function CreateForm({ onDone }: { onDone: () => void }) {
  const [form] = Form.useForm<Values>();
  const create = useCreateRepo();
  const nav = useNavigate();
  const { message } = App.useApp();
  const kind = urlKind((Form.useWatch('url', form) ?? '').trim());
  const summary = useSummary();
  // undefined on the first render, before the field registers: the default is ticked.
  const custom = Form.useWatch('useDefaultWorkspace', form) === false;
  const id = Form.useWatch('id', form) ?? '';
  const { pathProblems, otherError } = routeFolderError(create.error, custom);

  const submit = (v: Values) => {
    create.mutate(createBody(v), {
      onSuccess: (r) => {
        form.resetFields();
        message.success(`Added ${r.id}`);
        onDone();
        nav(`/repos/${enc(r.id)}`);
      },
    });
  };

  return (
    <Form form={form} layout="vertical" autoComplete="off" preserve={false} requiredMark="optional"
      initialValues={{ useDefaultWorkspace: true, defaultBranch: 'main', projectType: 'dev' }} disabled={create.isPending}
      onValuesChange={() => { if (create.error) create.reset(); }} onFinish={submit}>
      <ApiErrorAlert error={otherError} />
      <Form.Item name="id" label="Repo id" rules={[
        { required: true, message: 'Enter an id' },
        { pattern: REPO_ID_RE, message: '1–40 characters: a–z, 0–9 and “-” (not at the start or end)' },
        { validator: (_, v?: string) => (v && RESERVED_REPO_IDS.includes(v) ? Promise.reject(new Error('This name is reserved')) : Promise.resolve()) },
      ]} extra="Used in API paths (POST /<id>/run-agent) and as the workspace folder name. Can’t be changed later.">
        <Input className="mono" autoComplete="off" spellCheck={false} placeholder="web" autoFocus />
      </Form.Item>
      <SourceLocation useDefault={!custom} defaultPath={defaultWorkspacePath(summary.data?.workspace_root, id)}
        customField={<WorkspacePathField id={id} serverError={pathProblems} autoFocus />} />
      {custom && <CustomPathWarning />}
      <UrlField kind={kind} />
      <BranchField />
      {kind === 'ssh' && <SshKeyField />}
      {kind === 'https' && (
        <TokenField required label="Access token"
          extra="Stored encrypted on the server and never shown again; only the last 4 characters are kept as a hint." />
      )}
      {kind === 'local' && <Alert type="info" showIcon style={{ marginBottom: 16 }} title="Clone from a local path is only accepted when the server runs with ALLOW_LOCAL_REPOS=true." />}
      <MetaFields />
      <FormActions pending={create.isPending} okText="Add repository" onCancel={onDone} />
    </Form>
  );
}

function InPlaceEditForm({ repo: r, onDone }: { repo: RepoStatus; onDone: () => void }) {
  const [form] = Form.useForm<Values>();
  const update = useUpdateRepo(r.id);
  const { message } = App.useApp();
  const summary = useSummary();
  const roots = summary.data?.existing_source_roots ?? [];

  const submit = (v: Values) => {
    const patch = inPlacePatch(r, v);
    if (!Object.keys(patch).length) { message.info('No changes to save'); onDone(); return; }
    update.mutate(patch, { onSuccess: () => { form.resetFields(); message.success(`Saved ${r.id}`); onDone(); } });
  };

  const err = update.error;
  // Validation problems (HTTP 400) go on the path field; other errors (409, 403, 5xx) stay in the alert.
  const pathProblems = isPathError(err);
  return (
    <Form form={form} layout="vertical" autoComplete="off" preserve={false} requiredMark="optional"
      initialValues={{ useDefaultWorkspace: false, sourcePath: r.source_path ?? '', ...metaInitial(r) }}
      disabled={update.isPending} onValuesChange={() => { if (err) update.reset(); }} onFinish={submit}>
      {err && !pathProblems && <ApiErrorAlert error={err} />}
      <SourceLocation useDefault={false} readOnly defaultPath={r.workspace_dir} disabledReason={SOURCE_FIXED_TOOLTIP}
        customField={<SourcePathField roots={roots} serverError={pathProblems ? problemsOf(err) : []} />} />
      <InPlaceWarning mode={summary.data?.claude_permission_mode} />
      <MetaFields />
      <FormActions pending={update.isPending} okText="Save changes" onCancel={onDone} />
    </Form>
  );
}

const cloneInitial = (r: RepoStatus) =>
  ({ url: r.url_display, defaultBranch: r.default_branch, sshKeyPath: r.auth.ssh_key_path ?? '', ...metaInitial(r) });

/** URL (with the URL-change warning), branch, ssh key and token of a cloned repo, for both clone edit forms. */
function CloneEditFields({ repo: r }: { repo: RepoStatus }) {
  const form = Form.useFormInstance<Values>();
  const url = (Form.useWatch('url', form) ?? r.url_display).trim();
  const kind = urlKind(url);
  const urlChanged = url !== r.url_display;
  const need = tokenRequirement(r, url);
  const drops = tokenWillDrop(r, url);
  const busy = Boolean(r.running_job_id) || r.counts.pulling > 0;

  const tokenLabel = need === 'required' ? 'Access token for the new URL' : r.auth.token ? 'Replace token (optional)' : 'Access token (optional)';
  const tokenExtra = need === 'required'
    ? (r.auth.kind === 'https' && r.auth.token
        ? `Required: the stored token only works for ${httpsOrigin(r.url_display) ?? 'the old host'}.`
        : 'Required: this repo has no token for an https remote yet.')
    : r.auth.token
      ? <>Current token <span className="mono">{tokenHint(r.auth.token.hint)}</span>. Leave empty to keep it.</>
      : 'No token stored: syncs will fail until one is set.';

  return (
    <>
      <UrlField kind={kind} />
      {urlChanged && (
        <Alert type="warning" showIcon style={{ marginBottom: 16 }} title="Changing the URL"
          description={
            <ul style={{ margin: 0, paddingInlineStart: 18 }}>
              <li><MonoPart text={workspaceLabel(r).urlChangeNote} part="git remote set-url origin <new url>" /></li>
              {busy && <li>A job is running: the server refuses URL changes until it finishes.</li>}
              {drops && <li>The stored token ({tokenHint(r.auth.token?.hint ?? '')}) is deleted{kind === 'https' ? ' and replaced by the one below' : ''}.</li>}
            </ul>
          } />
      )}
      <BranchField />
      {kind === 'ssh' && <SshKeyField />}
      {need !== 'none' && <TokenField required={need === 'required'} label={tokenLabel} extra={tokenExtra} />}
    </>
  );
}

function CustomPathEditForm({ repo: r, onDone }: { repo: RepoStatus; onDone: () => void }) {
  const [form] = Form.useForm<Values>();
  const update = useUpdateRepo(r.id);
  const { message } = App.useApp();
  const { pathProblems, otherError } = routeFolderError(update.error, true);

  const submit = (v: Values) => {
    const patch = customPathPatch(r, v);
    if (!Object.keys(patch).length) { message.info('No changes to save'); onDone(); return; }
    update.mutate(patch, { onSuccess: () => { form.resetFields(); message.success(`Saved ${r.id}`); onDone(); } });
  };

  return (
    <Form form={form} layout="vertical" autoComplete="off" preserve={false} requiredMark="optional"
      initialValues={{ useDefaultWorkspace: false, workspacePath: r.workspace_path ?? '', ...cloneInitial(r) }}
      disabled={update.isPending} onValuesChange={() => { if (update.error) update.reset(); }} onFinish={submit}>
      <ApiErrorAlert error={otherError} />
      <SourceLocation useDefault={false} readOnly defaultPath={r.workspace_dir} disabledReason={SOURCE_FIXED_TOOLTIP}
        customField={<WorkspacePathField id={r.id} serverError={pathProblems} />} />
      <CustomPathWarning />
      <CloneEditFields repo={r} />
      <MetaFields />
      <FormActions pending={update.isPending} okText="Save changes" onCancel={onDone} />
    </Form>
  );
}

function EditForm({ repo: r, onDone }: { repo: RepoStatus; onDone: () => void }) {
  const [form] = Form.useForm<Values>();
  const update = useUpdateRepo(r.id);
  const { message } = App.useApp();

  const submit = (v: Values) => {
    const patch = clonePatch(r, v);
    if (!Object.keys(patch).length) { message.info('No changes to save'); onDone(); return; }
    update.mutate(patch, { onSuccess: () => { form.resetFields(); message.success(`Saved ${r.id}`); onDone(); } });
  };

  return (
    <Form form={form} layout="vertical" autoComplete="off" preserve={false} requiredMark="optional"
      initialValues={{ useDefaultWorkspace: true, ...cloneInitial(r) }}
      disabled={update.isPending} onValuesChange={() => { if (update.error) update.reset(); }} onFinish={submit}>
      <ApiErrorAlert error={update.error} />
      <SourceLocation useDefault readOnly defaultPath={r.workspace_dir} disabledReason={SOURCE_FIXED_TOOLTIP} />
      <CloneEditFields repo={r} />
      <MetaFields />
      <FormActions pending={update.isPending} okText="Save changes" onCancel={onDone} />
    </Form>
  );
}
