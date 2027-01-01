# Changelog

## [0.2.1](https://github.com/wridgeu/codemirror-lang-abap/compare/codemirror-lang-abap-v0.2.0...codemirror-lang-abap-v0.2.1) (2027-01-01)


### Bug Fixes

* **codemirror-lang-abap:** keep AMDP SQL lookups stable after comments ([a315dfc](https://github.com/wridgeu/codemirror-lang-abap/commit/a315dfc4fef3dd4d4023d332f51cc8ea766d7c68))
* sync ABAP highlighting and completion with abaplint 2.120.158 ([7f53b5d](https://github.com/wridgeu/codemirror-lang-abap/commit/7f53b5d550eabb804d8a8616e28f307ac3f205ac)), closes [#16](https://github.com/wridgeu/codemirror-lang-abap/issues/16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * lezer-abap bumped from ^0.2.0 to ^0.2.1

## [0.2.0](https://github.com/wridgeu/codemirror-lang-abap/compare/codemirror-lang-abap-v0.1.1...codemirror-lang-abap-v0.2.0) (2026-12-26)


### Features

* **codemirror-lang-abap:** complete tables and columns in UPDATE statements ([72ddb27](https://github.com/wridgeu/codemirror-lang-abap/commit/72ddb27ac77ea931fae92fad1b2e4fad96440b7f))
* **codemirror-lang-abap:** offer the fields of TABLES work areas ([4888d7d](https://github.com/wridgeu/codemirror-lang-abap/commit/4888d7d226bea9b1290f5180622101226d02d35f))
* support UPDATE schema completion, GET time LATE and document limits ([4974888](https://github.com/wridgeu/codemirror-lang-abap/commit/4974888b69ea0d2201dccbf028175b47b51f72b8))


### Bug Fixes

* **codemirror-lang-abap:** comment each line in its language and undo exactly that ([68b8b3f](https://github.com/wridgeu/codemirror-lang-abap/commit/68b8b3fae2545fb7b0d41262c2653e861e013d30))
* **codemirror-lang-abap:** find the line of a LOOP in its GROUP BY and the helpers of REDUCE ([2869b70](https://github.com/wridgeu/codemirror-lang-abap/commit/2869b70c51e83d3531aee3a8c0b2c7a54c4594af))
* **codemirror-lang-abap:** fix SQL/schema, outline, AMDP overlay and lint ([e04ede8](https://github.com/wridgeu/codemirror-lang-abap/commit/e04ede808a6b33dfa8e64d32ba34904acb4e894e))
* **codemirror-lang-abap:** keep SQL intact in Mod-/ and blocks with an ELSE in Enter ([2e17e71](https://github.com/wridgeu/codemirror-lang-abap/commit/2e17e715e9b1d8988379f707a3ad33f3c0b9d8f4))
* **codemirror-lang-abap:** lay out the statements in a structure on their own ([d0ece18](https://github.com/wridgeu/codemirror-lang-abap/commit/d0ece1846b2940041e2872b6d54381c203943f49))
* **codemirror-lang-abap:** leave the lines of native SQL where they are ([74cf58d](https://github.com/wridgeu/codemirror-lang-abap/commit/74cf58d72ead48a7ab489858fa62006f17f60fc7))
* **codemirror-lang-abap:** look names up in statements that break off without an exception ([e9923bb](https://github.com/wridgeu/codemirror-lang-abap/commit/e9923bb0ed860f1fb9baed1149b15d080b607dd0))
* **codemirror-lang-abap:** look what a call names up before its parameters only ([88e55b8](https://github.com/wridgeu/codemirror-lang-abap/commit/88e55b86c4bdc72c89d081e024cb57dce4b6b009))
* **codemirror-lang-abap:** look what follows TYPE up as a type unless it is data ([7a641ee](https://github.com/wridgeu/codemirror-lang-abap/commit/7a641ee78b67cc8164caebaca3e9f9d3b7227eb3))
* **codemirror-lang-abap:** move END OF and closing brackets into place while typing ([f75e342](https://github.com/wridgeu/codemirror-lang-abap/commit/f75e342d0848c7398d58db8b172f2a4bd3c59aa7))
* **codemirror-lang-abap:** offer no names of a block right behind its END ([2847ad6](https://github.com/wridgeu/codemirror-lang-abap/commit/2847ad6bf764dff345314db48b4b59ca81646b55))
* **codemirror-lang-abap:** offer types only where ABAP takes them, also behind lif~ ([b842a65](https://github.com/wridgeu/codemirror-lang-abap/commit/b842a654bd692f3de7169657667b20955fc9aa3f))
* **codemirror-lang-abap:** reindent METHOD, CLASS and GET as they are typed ([e149690](https://github.com/wridgeu/codemirror-lang-abap/commit/e149690d95868c3d346456fb7554c835d362808b))
* comment embedded SQL as SQL where the editor has not parsed that far ([91f43ce](https://github.com/wridgeu/codemirror-lang-abap/commit/91f43ce4499831d706593969e65d12a40a080bdf))
* distinguish SQL table targets from clauses and strengthen mutation coverage ([6fbb259](https://github.com/wridgeu/codemirror-lang-abap/commit/6fbb259f783765412afdd1a5f9042164aec75399))
* end blocks without their END keyword by rules, not by error recovery ([08f928f](https://github.com/wridgeu/codemirror-lang-abap/commit/08f928fbe66c709244afeeb60d3717170eebaebd))
* guard SQL comment fallback and recover methods after incomplete enhancements ([3159636](https://github.com/wridgeu/codemirror-lang-abap/commit/3159636aa901c1133783e45ea2c6a15432d5e2b9))
* harden ABAP parsing, SQL resolution and editor commands ([14690ac](https://github.com/wridgeu/codemirror-lang-abap/commit/14690ac396e96e428ae1d3e7d1987e1a3d19bca0))
* harden ABAP parsing, SQL resolution and editor commands ([6cb4e48](https://github.com/wridgeu/codemirror-lang-abap/commit/6cb4e489306aadeeb032eb054352cb9e92f1a3b1))
* indent the body of a macro like the same code outside of it ([8599e62](https://github.com/wridgeu/codemirror-lang-abap/commit/8599e62b5fe1a711dab3d744ac0f91df69f9c5f4))
* **lezer-abap:** check random abaplint sentences and fix the keywords they show ([822c825](https://github.com/wridgeu/codemirror-lang-abap/commit/822c8252d92c13b32e816b6a0bab8a76f7cad59c))
* **lezer-abap:** end SQL at its closing line whatever quote or comment is open ([1c920ac](https://github.com/wridgeu/codemirror-lang-abap/commit/1c920acfe473bc362a759f9adb4337f876741f38))
* **lezer-abap:** read built-in type words as names where no type stands ([97241d8](https://github.com/wridgeu/codemirror-lang-abap/commit/97241d8a02d05425da8a73ef4d205bf55e5e1848))
* line a closer up with its block while a block in it is unclosed ([c118a9c](https://github.com/wridgeu/codemirror-lang-abap/commit/c118a9c676475e7fe1c2f4b8f77356d63a2b019d))
* plan reversible SQL comments and derive macro indentation from syntax ([bfe6155](https://github.com/wridgeu/codemirror-lang-abap/commit/bfe6155044bed7247d56bd006808526291ccb18e))
* preserve chained query prefixes and defer ambiguous comment edits ([6ef0409](https://github.com/wridgeu/codemirror-lang-abap/commit/6ef040969fd0a936c140d6121c1eb5defd18e1d9))
* preserve leading SQL operators on single-line comment toggles ([7486e05](https://github.com/wridgeu/codemirror-lang-abap/commit/7486e058e66099919335d2a597ef47a97cbc167c))
* preserve SQL continuations and isolate query clauses across set operators ([05ee664](https://github.com/wridgeu/codemirror-lang-abap/commit/05ee664fcacb17e5c8e861b95a47235c10f74afe))
* preserve SQL operators and distinguish ABAP calls, comparisons and procedure boundaries ([26b5b9f](https://github.com/wridgeu/codemirror-lang-abap/commit/26b5b9fda7ad986680195de6cedb41ec3f093926))
* read each ABAP SQL statement once to tell its names apart ([0c32daf](https://github.com/wridgeu/codemirror-lang-abap/commit/0c32daf32822d72a04fd2c958ad90761771c5ff7))
* read each declaration once and look names up by one set of rules ([f53e751](https://github.com/wridgeu/codemirror-lang-abap/commit/f53e751a22d639029fe629e32b2663d4df9a0413))
* read more clauses of ABAP SQL and simplify schema completion ([fed7ce4](https://github.com/wridgeu/codemirror-lang-abap/commit/fed7ce4a4a65be7acebe32899fc03e9c5a88529d))
* resolve names in one pass without caches that cut lookups short ([64f5729](https://github.com/wridgeu/codemirror-lang-abap/commit/64f57299d49195f5fd34d7db70e90483ec2429c9))
* round-trip SQL comments and indent multiline macro queries ([29969fb](https://github.com/wridgeu/codemirror-lang-abap/commit/29969fb6baf79ead24abf419f5d6aa872fd8bac3))
* separate editor edits from dispatch and preserve SQL context across selections ([ec50fe9](https://github.com/wridgeu/codemirror-lang-abap/commit/ec50fe951228a9ba3a0542d592662f3063279217))
* stop offering columns after a finished condition of ABAP SQL ([11bc539](https://github.com/wridgeu/codemirror-lang-abap/commit/11bc53904a2cd1552a14e65fcb7cbf30d7ec6d40))
* tell in one place where native SQL stands ([b2ceb4f](https://github.com/wridgeu/codemirror-lang-abap/commit/b2ceb4f0bf527c5d756b4e1597a6a305788931b3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * lezer-abap bumped from ^0.1.1 to ^0.2.0

## [0.1.1](https://github.com/wridgeu/codemirror-lang-abap/compare/codemirror-lang-abap-v0.1.0...codemirror-lang-abap-v0.1.1) (2026-12-17)


### Bug Fixes

* clarify published jsdoc for word lists and language export ([b843f65](https://github.com/wridgeu/codemirror-lang-abap/commit/b843f65d7ddeb5eb75e7c3454a672e6770766fea))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * lezer-abap bumped from ^0.1.0 to ^0.1.1

## 0.1.0 (2026-12-17)


### Features

* **abap:** Lezer grammar and CodeMirror 6 language packages for ABAP ([8442fc5](https://github.com/wridgeu/codemirror-lang-abap/commit/8442fc5d16f84b0326387b6adeddacfcdb9d6ff2))
* add interactive CodeMirror 6 browser playground and expand schema mutation tests ([3d90b1d](https://github.com/wridgeu/codemirror-lang-abap/commit/3d90b1d945c5d8b09aaa994a198898c13de0e505))
* **codemirror-lang-abap:** add a pretty printer command ([8b4f99f](https://github.com/wridgeu/codemirror-lang-abap/commit/8b4f99f8a3d64ac0950798d31249017d800d32b0))
* **codemirror-lang-abap:** add snippets for declarations, constructors and common statements ([e2a1492](https://github.com/wridgeu/codemirror-lang-abap/commit/e2a14920c5ce2f12f369d424983fea9162373df8))
* **codemirror-lang-abap:** add table-expression chains, FOR/LET typing, and static DDIC schema ([b9aca96](https://github.com/wridgeu/codemirror-lang-abap/commit/b9aca96b590ed84c948eefc132cf0e04d7a189a2))
* **codemirror-lang-abap:** add the closing statement on Enter after a block opener ([97a4db9](https://github.com/wridgeu/codemirror-lang-abap/commit/97a4db9ed82848c3cd8f708da0ca46cdd92490a1))
* **codemirror-lang-abap:** check with abaplint in a worker through Comlink ([228f961](https://github.com/wridgeu/codemirror-lang-abap/commit/228f96134d85b4ba686e99ade9d510be8857fe58))
* **codemirror-lang-abap:** complete class members and structure components after selectors ([40a4557](https://github.com/wridgeu/codemirror-lang-abap/commit/40a4557c4c902077c8aadb6e554e2906aea32bfb))
* **codemirror-lang-abap:** complete declared classes, methods, forms and types by kind ([dcf4ece](https://github.com/wridgeu/codemirror-lang-abap/commit/dcf4ececeb4d71b2433049dc97aeed87e6e291d4))
* **codemirror-lang-abap:** describe ABAP for language lists and Markdown code blocks ([8ceec86](https://github.com/wridgeu/codemirror-lang-abap/commit/8ceec863cced3380940ef14699b09275e011682b))
* **codemirror-lang-abap:** fold multi-line brackets and order the CASE snippet fields ([4e67888](https://github.com/wridgeu/codemirror-lang-abap/commit/4e67888265f95ad07e5ccc1f4902f49c9c060ac6))
* **codemirror-lang-abap:** highlight the occurrences of the name at the cursor ([336ab35](https://github.com/wridgeu/codemirror-lang-abap/commit/336ab35e34d5bc0fe4725752de3b4fea59a18df2))
* **codemirror-lang-abap:** indent continuation lines as the pretty printer does ([ca2b34b](https://github.com/wridgeu/codemirror-lang-abap/commit/ca2b34bad2065486c5fafba042c1b5d043e6a67f))
* **codemirror-lang-abap:** lint with abaplint through codemirror-lang-abap/lint ([2644874](https://github.com/wridgeu/codemirror-lang-abap/commit/2644874512258876405fad5ae96f9a5e2a3b102c))
* **codemirror-lang-abap:** list classes, procedures and events with abapOutline ([bad9b26](https://github.com/wridgeu/codemirror-lang-abap/commit/bad9b268d335e921a75a4348e2c11811db8822fe))
* **codemirror-lang-abap:** nest control blocks inside macro bodies ([d3c20a5](https://github.com/wridgeu/codemirror-lang-abap/commit/d3c20a5f1d2df56d1a396db39e033592ddbbbc43))
* **codemirror-lang-abap:** offer keywords in the case typed, with a keywordCase option ([040deff](https://github.com/wridgeu/codemirror-lang-abap/commit/040deffc0af59c5d8fa2448834c484b409fc0d78))
* **codemirror-lang-abap:** parse native SQL and AMDP bodies with a given SQL language ([5abc25c](https://github.com/wridgeu/codemirror-lang-abap/commit/5abc25cf4d17e2de36999b9f7d089abb4b18e384))
* **codemirror-lang-abap:** pass an AbapConfig through abapWithSql ([9d4794b](https://github.com/wridgeu/codemirror-lang-abap/commit/9d4794b261d90325cbb0e96304e06ad6f125610c))
* **codemirror-lang-abap:** rank common statements above rare ones at a statement start ([0780875](https://github.com/wridgeu/codemirror-lang-abap/commit/07808758adf94afbd2f0f2f1b8a9d99fcf631249))
* **codemirror-lang-abap:** rank statement keywords and fitting additions first ([d8de1a6](https://github.com/wridgeu/codemirror-lang-abap/commit/d8de1a6341963289d092514f2f3f5f08e97457a7))
* **codemirror-lang-abap:** show a name's declaration on hover ([5b3a11a](https://github.com/wridgeu/codemirror-lang-abap/commit/5b3a11a9a3179ab2f75a6da4eab42d854c6615b8))
* **codemirror-lang-abap:** support MESH, WHEN TYPE INTO, ASSIGN TO, EML, and chained PERFORM ([9e01916](https://github.com/wridgeu/codemirror-lang-abap/commit/9e01916c3b55e3dd4278c91e26250c1505fc393f))
* **codemirror-lang-abap:** toggle `*` comments in column 1 as ADT does ([01c561d](https://github.com/wridgeu/codemirror-lang-abap/commit/01c561d12fe8b61359cd63d1977f86a6af811332))
* **codemirror-lang-abap:** TypeScript port with completion and snippets ([16c7098](https://github.com/wridgeu/codemirror-lang-abap/commit/16c70988a3a1701276e0a05cd17eaf4913bd74ff))
* **editor:** add a go-to-declaration command ([b7066b4](https://github.com/wridgeu/codemirror-lang-abap/commit/b7066b43747085470b69a8002bc06284a3f300f6))
* **packaging:** switch packages to ESM-only and validate with publint and attw ([4d0779d](https://github.com/wridgeu/codemirror-lang-abap/commit/4d0779dcf065536dd79fa5f0985abf9d62a509b2))
* ship a CommonJS build next to the ES modules ([b56bc55](https://github.com/wridgeu/codemirror-lang-abap/commit/b56bc553391db3043e7a58f339a4c6831e13af95))


### Bug Fixes

* cache SQL clause spans, fix MAX/NOT IN/@&lt;tab&gt;[]/WITH/BlockHeader edge cases ([45927b2](https://github.com/wridgeu/codemirror-lang-abap/commit/45927b29586849f5d84852db0afd11da84440629))
* check visible sql sources in classic rhs and guard tilde schema completion ([132627b](https://github.com/wridgeu/codemirror-lang-abap/commit/132627b8e5d379946e05d52acf50444daac088d1))
* **codemirror-lang-abap:** apply member visibility to members after a selector ([cefdd9a](https://github.com/wridgeu/codemirror-lang-abap/commit/cefdd9acf2b1286d2d1e1e09cdead6d279251321))
* **codemirror-lang-abap:** ask again for completions when the keyword case changes ([1b9ecbb](https://github.com/wridgeu/codemirror-lang-abap/commit/1b9ecbbebfd02093623626e9fac24f8af08e05ec))
* **codemirror-lang-abap:** bound includes, harden lint client, and fix resolution ([438c52a](https://github.com/wridgeu/codemirror-lang-abap/commit/438c52a7635112e7d2115d1d1173510aa29ed454))
* **codemirror-lang-abap:** bound resolution graphs, add worker sessions, and fix SQL toggle ([e302a9c](https://github.com/wridgeu/codemirror-lang-abap/commit/e302a9c7c9531d22dbf87a77bb26e063d26fee70))
* **codemirror-lang-abap:** bound the lint worker's recovery to one check per source and document ([5a145fc](https://github.com/wridgeu/codemirror-lang-abap/commit/5a145fcbac30a3c5583437c91d48dd499a27592d))
* **codemirror-lang-abap:** break lines with the configured separator on enter ([7d9cc06](https://github.com/wridgeu/codemirror-lang-abap/commit/7d9cc06258abccf0ab42819cfd08649cba9c2d6b))
* **codemirror-lang-abap:** cache friends and chain links, index callOf binders ([6907c0b](https://github.com/wridgeu/codemirror-lang-abap/commit/6907c0bbf4c1f58573c487528e0c74575c5c0393))
* **codemirror-lang-abap:** call each target of a chained CALL METHOD ([fa0d503](https://github.com/wridgeu/codemirror-lang-abap/commit/fa0d503abe0d36b868c1dcc30bc489f7246be856))
* **codemirror-lang-abap:** complete members of interfaces that include themselves ([965ab68](https://github.com/wridgeu/codemirror-lang-abap/commit/965ab6812d1bbb5269cc157a50dfdadcb1787248))
* **codemirror-lang-abap:** decide on the whole tree for Enter, ask again after ls- ([b733376](https://github.com/wridgeu/codemirror-lang-abap/commit/b733376cb504baab5585fe0cc3501f1407e866b4))
* **codemirror-lang-abap:** enter adds no closer to a branch and keeps a moved * an operator ([d0dc133](https://github.com/wridgeu/codemirror-lang-abap/commit/d0dc133272a17686e6aa49f51768e72f8b417eff))
* **codemirror-lang-abap:** find a block's closer past a pragma or comment ([1b7a3f9](https://github.com/wridgeu/codemirror-lang-abap/commit/1b7a3f9e5667407d8bed2f4b1b6f273217e49a05))
* **codemirror-lang-abap:** fix cached chain kind, cache bounds, and compose friends ([c72187c](https://github.com/wridgeu/codemirror-lang-abap/commit/c72187c56bc19bd3d32c74b57529f7f955216819))
* **codemirror-lang-abap:** fix FOR/LET binders, static checks, lint restart, and SQL toggle ([021a65f](https://github.com/wridgeu/codemirror-lang-abap/commit/021a65fe3a85f723a3c72d2b792d2ff22459fc8a))
* **codemirror-lang-abap:** fix include memoization, static completion, and SQL uncomment ([fe5ed7b](https://github.com/wridgeu/codemirror-lang-abap/commit/fe5ed7bbd550ccb9505e9d71111f7bfbe2aa03a0))
* **codemirror-lang-abap:** fix resolution, lint worker races, and perf hotspots ([bf79f55](https://github.com/wridgeu/codemirror-lang-abap/commit/bf79f55e2c93f0d094de1af68fb6a2a08e68cbf3))
* **codemirror-lang-abap:** fold brackets from the end of their first line ([abef691](https://github.com/wridgeu/codemirror-lang-abap/commit/abef6919c4ca7f889a7c078c8680e0b678ca5cfb))
* **codemirror-lang-abap:** give components to their structure, also over statements ([6b12001](https://github.com/wridgeu/codemirror-lang-abap/commit/6b120014f1931f486f3ecce869bd0f075f5e15a6))
* **codemirror-lang-abap:** give no completion path that matchbefore cut short ([47761de](https://github.com/wridgeu/codemirror-lang-abap/commit/47761defde18ffca98a1245467b00577a4b3aafb))
* **codemirror-lang-abap:** guard structOpening, handle ASSIGN CASTING, and harden request settle ([fb00d80](https://github.com/wridgeu/codemirror-lang-abap/commit/fb00d803563c06a78cda800f74249102daf010f6))
* **codemirror-lang-abap:** harden DDIC schema, FOR/LET binders, and table chains ([0bf8500](https://github.com/wridgeu/codemirror-lang-abap/commit/0bf8500d8c95eadbcca8adf4bc6c7253d822b282))
* **codemirror-lang-abap:** hide a structure from its own components ([54b9051](https://github.com/wridgeu/codemirror-lang-abap/commit/54b9051059859e2ebb4eb797656d47650be25452))
* **codemirror-lang-abap:** isolate budget cache, index binders, and fix SQL toggle and lint ready ([0a2446d](https://github.com/wridgeu/codemirror-lang-abap/commit/0a2446d737f015a0f44e3a46c037159071b24463))
* **codemirror-lang-abap:** isolate external types, nested FOR GROUP, and SQL LIKE ([5e3c956](https://github.com/wridgeu/codemirror-lang-abap/commit/5e3c9569e4ec3256f5b7034703a00b0e521bb4f0))
* **codemirror-lang-abap:** keep `*` comments in column 1 and stop reading names as keywords ([6593ba5](https://github.com/wridgeu/codemirror-lang-abap/commit/6593ba5716278a81b8536be9b80edb8fbb88f463))
* **codemirror-lang-abap:** keep each method's parameters with that method ([62ddf99](https://github.com/wridgeu/codemirror-lang-abap/commit/62ddf997e6bffb8e77de4d0f97e76f5a89a2bf7c))
* **codemirror-lang-abap:** keep global method names out of data declarations ([04b2ac1](https://github.com/wridgeu/codemirror-lang-abap/commit/04b2ac188214e4d5bf5fba34dc1870a959e19a0b))
* **codemirror-lang-abap:** keep sql text where the formatter reindents lines ([77297cb](https://github.com/wridgeu/codemirror-lang-abap/commit/77297cb098a4eaff6ec0b5486edc1d92ea3edb55))
* **codemirror-lang-abap:** keep the spaces that end an unfinished sql body ([35caa72](https://github.com/wridgeu/codemirror-lang-abap/commit/35caa7279d901d85c6c1b2f4eef754928ff41110))
* **codemirror-lang-abap:** keep the star of SQL itself on Mod-/ ([5d7b324](https://github.com/wridgeu/codemirror-lang-abap/commit/5d7b3243d5ceb11a904a8f927ecc030f3a53b1ba))
* **codemirror-lang-abap:** keep what a program means when pretty printing ([2c7bd08](https://github.com/wridgeu/codemirror-lang-abap/commit/2c7bd0843e7c7ebedaaff728d132867e4cf941b7))
* **codemirror-lang-abap:** key remembered lookups by what each namespace declares later ([1d15d4c](https://github.com/wridgeu/codemirror-lang-abap/commit/1d15d4cd08675a1aac81226b4b1ebfb5e6438a0b))
* **codemirror-lang-abap:** leave Mod-/ on selections with SQL lines to toggleComment ([3faf0a1](https://github.com/wridgeu/codemirror-lang-abap/commit/3faf0a14bd2d44620e4d5cf0147fe3967dd1e9db))
* **codemirror-lang-abap:** let a dead lint worker release destroyed editors ([53c8682](https://github.com/wridgeu/codemirror-lang-abap/commit/53c868296fe886cf20b86c58310c5a6824900ccc))
* **codemirror-lang-abap:** look names up in the namespace where they stand ([d15fb61](https://github.com/wridgeu/codemirror-lang-abap/commit/d15fb6194c83486dd0f5a90f561d16e3913b140b))
* **codemirror-lang-abap:** look up a member by its name alone only where it is seen ([0264ff3](https://github.com/wridgeu/codemirror-lang-abap/commit/0264ff32055cd0a73113f868eb814b022435fd80))
* **codemirror-lang-abap:** memoize aliases/depths, iterate interfaces, and guard lint reentrancy ([fb7b7a5](https://github.com/wridgeu/codemirror-lang-abap/commit/fb7b7a54e86202d6d404bcae65a9ea89aee1081f))
* **codemirror-lang-abap:** name a component interface's members by that interface ([18bce20](https://github.com/wridgeu/codemirror-lang-abap/commit/18bce20ca454ea5c29b12a7b64dca6a93c8e5dd7))
* **codemirror-lang-abap:** name a method's parameters only where it may be called ([0cd48a4](https://github.com/wridgeu/codemirror-lang-abap/commit/0cd48a48df818bfd8635f3990300cad83add2c51))
* **codemirror-lang-abap:** offer no event after a selector and a type only after =&gt; ([a8d76fe](https://github.com/wridgeu/codemirror-lang-abap/commit/a8d76fe2d89633ad1a984a320851d122db877d2c))
* **codemirror-lang-abap:** offer no me or super in a static method ([f344abc](https://github.com/wridgeu/codemirror-lang-abap/commit/f344abc5ab304766829c3610358816a9f07b3356))
* **codemirror-lang-abap:** one worker linter serves every editor and gives up on a dead worker ([1f4710e](https://github.com/wridgeu/codemirror-lang-abap/commit/1f4710ecc3df6a5769845c799b159bb16e83210d))
* **codemirror-lang-abap:** outline the methods a class definition declares ([89d3e99](https://github.com/wridgeu/codemirror-lang-abap/commit/89d3e99787c0184d506b0fcaae23f61364e61da3))
* **codemirror-lang-abap:** preserve constructor typing and populate chains in O(N) ([f65f22f](https://github.com/wridgeu/codemirror-lang-abap/commit/f65f22f2b534293f2f2df2919f339fca2b1d420e))
* **codemirror-lang-abap:** pretty-print long documents with the whole parse tree ([c39351a](https://github.com/wridgeu/codemirror-lang-abap/commit/c39351ac8897b7ffad5e31dc83937160b9f6d249))
* **codemirror-lang-abap:** raise peer minimums to versions that share one state and ship cjs types ([c07e100](https://github.com/wridgeu/codemirror-lang-abap/commit/c07e100bfdc5a6a71d65e165eb07d52e393c517c))
* **codemirror-lang-abap:** raise the @codemirror/lint peer floor to 6.5.0 ([fc038cb](https://github.com/wridgeu/codemirror-lang-abap/commit/fc038cbd3096b8e8e1b0ad85808702fc194b8b9a))
* **codemirror-lang-abap:** reach an interface only through a class that implements it ([a205a0f](https://github.com/wridgeu/codemirror-lang-abap/commit/a205a0fed4ecb0c71d0f00100b864e3e37ac2d70))
* **codemirror-lang-abap:** read a block's name past a comment in its header ([d0a2cb1](https://github.com/wridgeu/codemirror-lang-abap/commit/d0a2cb10af0693c798b915f5922e3ebe78ff3e36))
* **codemirror-lang-abap:** read a class member's own typing past the member ([3714088](https://github.com/wridgeu/codemirror-lang-abap/commit/3714088bf556d1cca6a22990a0f108338a674a25))
* **codemirror-lang-abap:** read a local name's typing where the name is declared ([5173387](https://github.com/wridgeu/codemirror-lang-abap/commit/517338734bd5361870da872ede262153c1d5287b))
* **codemirror-lang-abap:** read ABAP SQL host variables as names ([8881f6a](https://github.com/wridgeu/codemirror-lang-abap/commit/8881f6ac7acba690a188ed75df2ea3bc8a1fa950))
* **codemirror-lang-abap:** read inline declarations from the tree for completion ([27d4ed4](https://github.com/wridgeu/codemirror-lang-abap/commit/27d4ed4e5fc06d8c74ac42a813d93b51aae829fd))
* **codemirror-lang-abap:** read names where only a class stands as classes ([c262adf](https://github.com/wridgeu/codemirror-lang-abap/commit/c262adf2ab437f90d6a8428e6ae557c42b61d168))
* **codemirror-lang-abap:** read only host variables in native SQL as names ([612f705](https://github.com/wridgeu/codemirror-lang-abap/commit/612f7052d1d329fd8283754723ccc7db41f26b8c))
* **codemirror-lang-abap:** read statements past comments and pragmas between their tokens ([ebdd8e1](https://github.com/wridgeu/codemirror-lang-abap/commit/ebdd8e1877ba40b754cdb58a26529a2f95425b37))
* **codemirror-lang-abap:** read the first amdp body line's indentation as sql ([379ac98](https://github.com/wridgeu/codemirror-lang-abap/commit/379ac98c9c3688551f47010631a5652b36d83734))
* **codemirror-lang-abap:** reject sparse issue lists and positions from the lint worker ([e2a91e6](https://github.com/wridgeu/codemirror-lang-abap/commit/e2a91e6628be276717958c77c367b214f11bffd9))
* **codemirror-lang-abap:** resolve a bare method call past a variable of its name ([ff74ba9](https://github.com/wridgeu/codemirror-lang-abap/commit/ff74ba9e3bf2c4255a4bfc7e27a80fda8d4dc7ac))
* **codemirror-lang-abap:** resolve a qualified constructor type as a type ([e85db1d](https://github.com/wridgeu/codemirror-lang-abap/commit/e85db1de73947f3a175479780764d860924bde30))
* **codemirror-lang-abap:** resolve names by scope and selector chain ([69c0128](https://github.com/wridgeu/codemirror-lang-abap/commit/69c01287cea6210905a6b53fe745ca3575ac6902))
* **codemirror-lang-abap:** resolve RAISE EVENT arguments to the event's parameters ([8d864bc](https://github.com/wridgeu/codemirror-lang-abap/commit/8d864bcdc8be443ac5c29c00bc52a2c2563160c1))
* **codemirror-lang-abap:** resolve through calls, call statements, aliases and interface sections ([b5eab0e](https://github.com/wridgeu/codemirror-lang-abap/commit/b5eab0e42c3b463c126a09efe4e64b54210d55dd))
* **codemirror-lang-abap:** scope subqueries, guard SELECT *, and fix REF/GROUP binders ([cf7cd38](https://github.com/wridgeu/codemirror-lang-abap/commit/cf7cd385dea2605a99a028609a02fc8d29ac8088))
* **codemirror-lang-abap:** see a declared name only after its declaration item ([29e86aa](https://github.com/wridgeu/codemirror-lang-abap/commit/29e86aa8b7610721300c15ed98a41ac1cf7eed63))
* **codemirror-lang-abap:** see a procedure's own names from their declaration on ([e86a1a5](https://github.com/wridgeu/codemirror-lang-abap/commit/e86a1a5dd3dc2be7117aec5ca908fed33bea3d20))
* **codemirror-lang-abap:** see an inline declaration's name after its statement ([ebbbd9b](https://github.com/wridgeu/codemirror-lang-abap/commit/ebbbd9b3c2e73af413c061597de7f08319a49748))
* **codemirror-lang-abap:** settle every worker lint check and drop removed sources' answers ([8be5867](https://github.com/wridgeu/codemirror-lang-abap/commit/8be58670af8b14267f963cea9de30737b3e657ee))
* **codemirror-lang-abap:** star every line of a mixed abap and sql selection on mod-/ ([5ce0ff9](https://github.com/wridgeu/codemirror-lang-abap/commit/5ce0ff98d1cd653317de726fd4828d79f8f7aec2))
* **codemirror-lang-abap:** type REF constructors as data references ([02e3721](https://github.com/wridgeu/codemirror-lang-abap/commit/02e3721ef6eacef64d9aa125b92dea9d59e23008))
* **codemirror-lang-abap:** type REFERENCE INTO DATA( ) as a reference to a line ([978189d](https://github.com/wridgeu/codemirror-lang-abap/commit/978189d38e5465a3da648b0360f454a15c4b9d26))
* **codemirror-lang-abap:** unify chain resolution, lift alias cap, and harden lint client ([4ddb952](https://github.com/wridgeu/codemirror-lang-abap/commit/4ddb95287a9fcef0738ea4d084a1708da4248e7f))
* **editor:** respect read-only state in editing commands ([5a95436](https://github.com/wridgeu/codemirror-lang-abap/commit/5a95436502607f6218b9d3b2b5cb452a2107e4ed))
* guard cte column lists, preserve +cte items, and unwrap union cte scopes ([3797890](https://github.com/wridgeu/codemirror-lang-abap/commit/37978904745fe97f99edfa5deca5faaa4575176b))
* guard non-aggregate prefixes and compound host incomplete offsets ([ee2f8b7](https://github.com/wridgeu/codemirror-lang-abap/commit/ee2f8b72769d36967b00ba6dfea8e45347abaa14))
* handle +cte names, selector-attached words, cte union bounds, and host scopes ([06309be](https://github.com/wridgeu/codemirror-lang-abap/commit/06309be8c082e3c62af9dea43716d82c40ab1095))
* handle aliased tables, dynamic join aliases, and cds params in schema ([2e36b6e](https://github.com/wridgeu/codemirror-lang-abap/commit/2e36b6e779ca52a321fc232e61afc39fb10a0d11))
* handle CORRESPONDING FIELDS, @&lt;fs&gt; chains, dynamic SQL, CTEs, and SELECT scopes ([81bbb06](https://github.com/wridgeu/codemirror-lang-abap/commit/81bbb06ae0b922dc2532ebe2098126c261b698e8))
* handle cte sources, host table chains, and keyword sql aliases ([ad62f96](https://github.com/wridgeu/codemirror-lang-abap/commit/ad62f96368fb2887d6244f0bb169f0e4da670dcc))
* handle db dml client/connection additions and dynamic insert into ([396a10d](https://github.com/wridgeu/codemirror-lang-abap/commit/396a10da7b1f6ebb8912758815732cb834ead6f3))
* handle sql as-as, comparison-word, and line-start block-word aliases ([2523ddd](https://github.com/wridgeu/codemirror-lang-abap/commit/2523ddd7c03535cf52f74a7c86c044819cdafd11))
* invalidate lint cache on worker restart and handle UPDATE FROM/dynamic/OPEN CURSOR ([ea0e835](https://github.com/wridgeu/codemirror-lang-abap/commit/ea0e83560b06df2d7bb8eaacf2345d089fb181e3))
* isolate chained sql resolution, restore schema guards, and polish docs ([8a28d9c](https://github.com/wridgeu/codemirror-lang-abap/commit/8a28d9c1595ce6076b18e4a4397f7c7da8004b9e))
* keep escaped into-table targets, skip bracketed host keys, and guard @! prefix ([0bee0b6](https://github.com/wridgeu/codemirror-lang-abap/commit/0bee0b60f13a66e103cc1e74ef19efe2941e5128))
* **lezer-abap:** handle chained SQL commas, keyword sources, and literal/operator items ([2fa96b1](https://github.com/wridgeu/codemirror-lang-abap/commit/2fa96b19ed1a5cb73c694a41796040a00cbf8428))
* **lezer-abap:** preserve SQL comma/star markers and keyword comma columns ([9678ee7](https://github.com/wridgeu/codemirror-lang-abap/commit/9678ee71dd34e036a8ca6b4d41d6539e6272f87f))
* **lezer-abap:** the ! of an escaped name is a skipped mark, not part of the name ([e68d83d](https://github.com/wridgeu/codemirror-lang-abap/commit/e68d83d0bfc11faf15f8ab20246ff7f8a46f2062))
* **lint:** check the document submitted to the worker queue ([ac05122](https://github.com/wridgeu/codemirror-lang-abap/commit/ac051221b02070a939642d5b7609d20a400ff824))
* **lint:** check the waiting document once a late worker answers ([9e5d7c1](https://github.com/wridgeu/codemirror-lang-abap/commit/9e5d7c1d9231d80c9b7c0e75c7f4240ad160a35c))
* **lint:** drop the late answers of a worker source the editor no longer runs ([0875d5b](https://github.com/wridgeu/codemirror-lang-abap/commit/0875d5bf62995f4083789441558b66f87fac09b5))
* **lint:** share one client per worker endpoint and never close it ([ac16e8f](https://github.com/wridgeu/codemirror-lang-abap/commit/ac16e8f951088edabb2602404acd6245178043d1))
* **lint:** wait for the worker to serve and send no checks to one that owes an answer ([3699ba1](https://github.com/wridgeu/codemirror-lang-abap/commit/3699ba12778e9a14e01119a77552354918a9c008))
* memoize and guard parenthesized sql scope unwrapping ([3205295](https://github.com/wridgeu/codemirror-lang-abap/commit/3205295c2f259e6ea33148d820e9273984de3a27))
* multiline SQL strings, FORM occurrences, Open SQL names, UNION aliases, and PORT config ([873ad99](https://github.com/wridgeu/codemirror-lang-abap/commit/873ad99573691fa040cb4fef548aa06306aaab96))
* preserve delete using key, static sql connections, and paren joins ([66c2d15](https://github.com/wridgeu/codemirror-lang-abap/commit/66c2d15cb59aa1adf45310c9d7f333338e2f78c4))
* preserve end as alias in sql case and isolate cte scopes ([4991164](https://github.com/wridgeu/codemirror-lang-abap/commit/4991164d06c33a9fa918cc706b8969ee52689da1))
* preserve internal DELETE FROM, add PRODUCT aggregate, INSERT INTO, and tight dynamic parens ([3b20265](https://github.com/wridgeu/codemirror-lang-abap/commit/3b20265132800ea013662ea0f52a7051e58fba39))
* preserve unary aggregate minus, skip qualified sql items, and support escaped hosts ([df78f9f](https://github.com/wridgeu/codemirror-lang-abap/commit/df78f9f6b8a66e4102e5bd2f70aa8274babe824b))
* recover sql from after incomplete tilde and block dynamic qualifier fallback ([b24ce0e](https://github.com/wridgeu/codemirror-lang-abap/commit/b24ce0eedba8691e48d913fbb53adab81e69df21))
* require attached aggregate parens, DB DML tables, AND dynamic WHERE, and FOR UPDATE ([b99e472](https://github.com/wridgeu/codemirror-lang-abap/commit/b99e472ca86f8682827a3f5d2b4f09708af634e5))
* resolve grouped join clauses and dynamic sources and block host tilde fallback ([ca7b8ec](https://github.com/wridgeu/codemirror-lang-abap/commit/ca7b8ec3075684529c3f01136c9973fd941d1487))
* **schema:** only advance past consumed SQL sources and pin cheat-sheets corpus ([353ee50](https://github.com/wridgeu/codemirror-lang-abap/commit/353ee50820bf682dd021c31f64d35e5fbbf18c91))
* **scripts:** build an editor in check:consumers and check a mixed install ([ebb5980](https://github.com/wridgeu/codemirror-lang-abap/commit/ebb5980d3ae387f41189ba79b0d881e6fe3a4d12))
* **scripts:** fail pack:check and the package test without a build ([ef16b0e](https://github.com/wridgeu/codemirror-lang-abap/commit/ef16b0ea9152b5f31994598ee1de37014705e0cd))
* skip dynamic sql sources in join groups and guard not-in shortcut ([19e1af4](https://github.com/wridgeu/codemirror-lang-abap/commit/19e1af4c45557503410e1e98a4eaab23d29147b5))
* **sql:** harden CASE operand/end tracking and accept keyword-named table sources ([d295002](https://github.com/wridgeu/codemirror-lang-abap/commit/d295002f34a81c543ac49f9278e8dddcdaa65110))
* **sql:** isolate chained SELECT branches and ignore JOIN ON predicate operands ([20d7cd0](https://github.com/wridgeu/codemirror-lang-abap/commit/20d7cd01cd000b03fbadbfae0c878c07a62a8a80))
* **sql:** refine ON operand detection and scope pending chain colons to SQL sources ([258b19f](https://github.com/wridgeu/codemirror-lang-abap/commit/258b19ff607b0245059cc3a23b61fc7860f2afe4))
* **sql:** split searched/simple CASE lookahead and skip consumed chained sources ([220282c](https://github.com/wridgeu/codemirror-lang-abap/commit/220282ccea11252d33fc6f318e0496e1dcd36358))
* **sql:** track CASE operand state and recognize Identifier AS in isTableToken ([06c6288](https://github.com/wridgeu/codemirror-lang-abap/commit/06c6288e5d14f041c6acf0b0e9f54d11f4d6b851))
* **sql:** track ON operand state explicitly and handle recovered FROM: ([ab3d291](https://github.com/wridgeu/codemirror-lang-abap/commit/ab3d2913192da18006e712298dc16863fb0868ea))
* **sql:** use source/on state machine in findFieldsStart and carry pending chain sources ([eda3b20](https://github.com/wridgeu/codemirror-lang-abap/commit/eda3b209105cb021efb5a9931a9012ccde2a58cc))
* support chained and field-symbol host offsets and trailing offset plus ([8b7c75c](https://github.com/wridgeu/codemirror-lang-abap/commit/8b7c75c1d374db72db85ba276a82cffca9f7a3c1))
* take [@codemirror](https://github.com/codemirror) packages as peer dependencies, with the oldest versions that work ([e816a40](https://github.com/wridgeu/codemirror-lang-abap/commit/e816a4045b39ba811f833f2657ed616b1e6576d2))
* tokenize sql aliases after as and ignore projection aliases in select lists ([0e22d56](https://github.com/wridgeu/codemirror-lang-abap/commit/0e22d56a1e8de3160f08135d6f9ea7b48e44debb))
* tokenize sql as text as identifier and extend host table-body anchors ([88522c8](https://github.com/wridgeu/codemirror-lang-abap/commit/88522c844844871ad4d70f293fb0d4eba7298bdc))
* track dynamic join aliases in resolve and nested join on clauses in schema ([70b8e18](https://github.com/wridgeu/codemirror-lang-abap/commit/70b8e18f9075f4e40a0b3cb3130c0fb2eb38c1d0))
* treat classic sql join qualifiers as columns and allow resolved table over interface ([01e360d](https://github.com/wridgeu/codemirror-lang-abap/commit/01e360d68251c6fab0d2b85c317cb49a19399c97))
* treat host substring offset and length operands as abap in sql ([97f497a](https://github.com/wridgeu/codemirror-lang-abap/commit/97f497ac2921e0b6fe4a6f55d22410823000f019))
* unify offset targets for escaped, namespaced, and incomplete field-symbol offsets ([7ed622f](https://github.com/wridgeu/codemirror-lang-abap/commit/7ed622f9ad9e7af581aa7b2643e985f62fa71526))


### Performance Improvements

* **codemirror-lang-abap:** keep the fold range of a block with its tree ([c294bab](https://github.com/wridgeu/codemirror-lang-abap/commit/c294bab986f39105085bbee307a44eb684aa0307))
* **codemirror-lang-abap:** keep the nesting depths of a macro body per document ([5bd72f2](https://github.com/wridgeu/codemirror-lang-abap/commit/5bd72f23dfd3beeae938d76ce94d8b1a60aaab39))
* **codemirror-lang-abap:** keep the scopes of blocks across edits ([9e797a3](https://github.com/wridgeu/codemirror-lang-abap/commit/9e797a32456194a09f246a99c59a2d72696930c3))
* **codemirror-lang-abap:** look for a parameter's method only for names outside procedures ([529c248](https://github.com/wridgeu/codemirror-lang-abap/commit/529c2487b791594a979158db19936bc1d9245491))
* **codemirror-lang-abap:** mark the occurrences of a name in the visible ranges only ([9120165](https://github.com/wridgeu/codemirror-lang-abap/commit/912016563c9557e11e103152dc31cb724afcba1c))
* **codemirror-lang-abap:** outline from a parse of at most 20 ms ([971ed14](https://github.com/wridgeu/codemirror-lang-abap/commit/971ed144055cc0dbbbc67efa9ee24335447dcdd6))
* **codemirror-lang-abap:** read each composed interface once per member completion ([aa790fe](https://github.com/wridgeu/codemirror-lang-abap/commit/aa790fe7517de22460a27da15f9e929099882678))
* **codemirror-lang-abap:** scan procedure bodies only when completing inside them ([bd13cfb](https://github.com/wridgeu/codemirror-lang-abap/commit/bd13cfb60a623c73c6626879fc3fad6223ffecbb))
* **pretty:** collect keyword edits and sql ranges in one pass ([3c697cc](https://github.com/wridgeu/codemirror-lang-abap/commit/3c697cc6e7ad8614c709884cdb6ce3bdee0a31c0))
