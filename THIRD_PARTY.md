# Third-party notices

This file holds the notices for outside code and fonts that are copied into what this project ships. Everything else this project uses at run time is installed from npm (see `package.json`) and keeps its own license.

## Preact

The pages built from `web/` (`/map`, `/labels`, `/move` and the picture of the house) are single files that bundle Preact, used through `preact/compat` in place of React. Each built page (`public/map.html`, `public/labels.html`, `public/move.html`, `public/house-picture.html`) starts its script with a short notice for it. Preact is MIT licensed:

```
The MIT License (MIT)

Copyright (c) 2015-present Jason Miller

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Source: https://github.com/preactjs/preact

## Bricolage Grotesque

The headline font. A Bold subset is served from `public/brand/fonts/BricolageGrotesque-Bold-subset.woff2` and is also embedded in `public/house-picture.html`, which has no network when it is drawn. Copyright 2022 The Bricolage Grotesque Project Authors (https://github.com/ateliertriay/bricolage). It is licensed under the SIL Open Font License, Version 1.1. The full license text is in `public/brand/fonts/OFL-BricolageGrotesque.txt`.
