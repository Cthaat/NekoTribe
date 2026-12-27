import assert from 'node:assert/strict';
import test from 'node:test';
import { useForm } from 'vee-validate';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { getFieldShape, getObjectFields } from '../app/components/ui/auto-form/utils.ts';
import { toTypedSchema } from '../app/lib/zod-form.ts';
import * as z from 'zod';

test('the installed form adapter validates values and reports union errors', async () => {
  const schema = toTypedSchema(z.object({
    email: z.string().trim().email(),
    contact: z.union([z.string().email(), z.literal('')])
  }));

  const valid = await schema.parse({
    email: ' member@example.test ',
    contact: ''
  });
  assert.deepEqual(valid.errors, []);
  assert.equal(valid.value.email, 'member@example.test');

  const invalid = await schema.parse({ email: 'invalid', contact: false });
  assert.deepEqual(invalid.errors.map(error => error.path).sort(), ['contact', 'email']);
  assert.ok(invalid.errors.every(error => error.errors.length > 0));
});

test('the installed form adapter describes nested required and optional fields', () => {
  const schema = toTypedSchema(z.object({
    profile: z.object({ email: z.string().email(), bio: z.string().optional() })
  }));

  assert.deepEqual(schema.describe('profile.email'), { exists: true, required: true });
  assert.deepEqual(schema.describe('profile.bio'), { exists: true, required: false });
  assert.deepEqual(schema.describe('profile.missing'), { exists: false, required: false });
});

test('the installed form adapter retains defaults while casting invalid form input', () => {
  const schema = toTypedSchema(z.object({
    email: z.string().email(),
    role: z.string().default('member'),
    profile: z.object({ language: z.string().default('zh') })
  }));

  assert.deepEqual(schema.cast({ email: 'invalid' }), {
    email: 'invalid', role: 'member', profile: { language: 'zh' }
  });
});

test('password confirmation refinements retain the field error path', async () => {
  const schema = toTypedSchema(z.object({
    password: z.string().min(6),
    confirmPassword: z.string().min(6)
  }).refine(value => value.password === value.confirmPassword, {
    path: ['confirmPassword'], message: 'Passwords must match'
  }));

  const invalid = await schema.parse({ password: 'example-one', confirmPassword: 'example-two' });
  assert.deepEqual(invalid.errors, [{ path: 'confirmPassword', errors: ['Passwords must match'] }]);
  assert.deepEqual((await schema.parse({ password: 'example-one', confirmPassword: 'example-one' })).errors, []);
});

test('nested union errors retain the array index and each branch field', async () => {
  const schema = toTypedSchema(z.object({
    contacts: z.array(z.union([z.object({ email: z.email() }), z.object({ phone: z.string() })]))
  }));
  const result = await schema.parse({ contacts: [{ phone: '123' }, {}] });
  assert.deepEqual(result.errors.map(error => error.path).sort(), [
    'contacts[1]', 'contacts[1].email', 'contacts[1].phone'
  ]);
});

test('optional containers expose indexed fields without accepting unknown paths', () => {
  const schema = toTypedSchema(z.object({
    urls: z.array(z.object({ value: z.string(), label: z.string().default('网站') })).optional()
  }));
  assert.deepEqual(schema.describe('urls'), { exists: true, required: false });
  assert.deepEqual(schema.describe('urls[0].value'), { exists: true, required: true });
  assert.deepEqual(schema.describe('urls.0.label'), { exists: true, required: false });
  for (const path of ['urls.invalid.value', 'urls[0].missing', 'constructor']) {
    assert.deepEqual(schema.describe(path), { exists: false, required: false });
  }
});

test('casting invalid arrays preserves edits and supplies independent defaults', () => {
  const schema = toTypedSchema(z.object({
    rows: z.array(z.object({ email: z.email(), tags: z.array(z.string()).default(() => []) }))
  }));
  const input = { rows: [{ email: 'unfinished' }, { email: 'second', tags: ['edited'] }] };
  const cast = schema.cast(input);
  assert.deepEqual(cast.rows[0], { email: 'unfinished', tags: [] });
  assert.deepEqual(cast.rows[1], input.rows[1]);
  cast.rows[0].tags.push('new');
  assert.deepEqual(schema.cast(input).rows[0].tags, []);
  assert.equal(Object.hasOwn(input.rows[0], 'tags'), false);
});

test('AutoForm reads wrapped objects, enum defaults and array controls through transforms', () => {
  const source = z.object({
    role: z.enum(['member', 'admin']).default('member'),
    profile: z.object({ bio: z.string().nullable() }).optional(),
    tags: z.array(z.enum(['tech', 'art'])).default([])
  }).refine(value => value.role !== 'admin').transform(value => ({ ...value, active: true }));
  const fields = getObjectFields(source);
  assert.equal(fields.role.type, 'ZodEnum');
  assert.deepEqual(fields.role.options, ['member', 'admin']);
  assert.equal(fields.role.default, 'member');
  assert.equal(fields.profile.required, false);
  assert.equal(getObjectFields(fields.profile.schema).bio.required, false);
  assert.equal(fields.tags.type, 'ZodArray');
  assert.deepEqual(getFieldShape(fields.tags.schema.element).options, ['tech', 'art']);
});

test('VeeValidate uses Zod defaults, localized async errors and trimmed submit values in Vue', async () => {
  const validationSchema = toTypedSchema(z.object({
    name: z.string().trim().refine(async value => value !== 'taken', '用户名已存在'),
    role: z.string().default('member')
  }));
  const app = createSSRApp({
    async setup() {
      const form = useForm({ validationSchema, initialValues: { name: 'taken' } });
      assert.equal(form.values.role, 'member');
      const invalid = await form.validate();
      assert.equal(invalid.valid, false);
      assert.equal(invalid.errors.name, '用户名已存在');
      form.setFieldValue('name', ' edge ', false);
      let submitted;
      await form.handleSubmit(values => { submitted = values; })();
      assert.deepEqual(submitted, { name: 'edge', role: 'member' });
      return () => h('form');
    }
  });
  assert.equal(await renderToString(app), '<form></form>');
});
