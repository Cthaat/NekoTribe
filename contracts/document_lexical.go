package contracts

import _ "embed"

//go:embed requirements/group-document-lexical-v1.json
var documentLexicalRules string

// DocumentLexicalRules returns a copy of the cross-stack document retrieval rules.
func DocumentLexicalRules() []byte { return []byte(documentLexicalRules) }
