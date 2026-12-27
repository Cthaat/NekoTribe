import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '@vue/compiler-sfc';

// A submit handler cannot protect named fields until Vue has hydrated the page.
const templates = [
  'pages/auth/login.vue',
  'pages/auth/sign-up.vue',
  'pages/auth/forgot-password.vue',
  'pages/account/ai-provider.vue',
  'components/ProfileForm.vue',
  'components/SecurityPageEmail.vue',
  'components/SecurityPagePasswordForm.vue',
  'components/SecurityPagePasskeys.vue',
  'components/ui/auto-form/AutoForm.vue'
];

function* elements(node) {
  if (node.tag) yield node;
  for (const child of node.children ?? []) yield* elements(child);
}

for (const file of templates) {
  test(`${file} declares POST before hydration`, () => {
    const source = readFileSync(new URL('../app/' + file, import.meta.url), 'utf8');
    const { descriptor, errors } = parse(source, { filename: file });
    assert.deepEqual(errors, []);
    const nodes = [...elements(descriptor.template.ast)];
    const forms = nodes.filter(node => node.tag === 'form' ||
      (node.tag === 'component' && node.props.some(prop => prop.arg?.content === 'is' &&
        prop.exp?.content === 'formComponent')));
    assert.ok(forms.length > 0, 'expected an account form or the AutoForm wrapper');
    for (const form of forms) {
      const method = form.props.find(prop => prop.name === 'method');
      assert.equal(method?.value?.content.toLowerCase(), 'post');
      assert.ok(!form.props.some(prop => prop.arg?.content === 'method'), 'dynamic method override');
      if (form.tag === 'form') {
        assert.ok(form.props.some(prop => prop.name === 'on' && prop.arg?.content === 'submit'),
          'the existing client submission handler must remain connected');
      }
    }
    for (const node of nodes) {
      assert.ok(!node.props.some(prop => (prop.arg?.content ?? prop.name)?.toLowerCase() === 'formmethod'),
        'a submit button must not override the form method');
    }
  });
}
