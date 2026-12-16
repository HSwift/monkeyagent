import { asciiAlpha, markdownLineEndingOrSpace } from 'micromark-util-character';
import { codes } from 'micromark-util-symbol';
import type { Code, Extension, State, Tokenizer } from 'micromark-util-types';
import type { Plugin } from 'unified';

// Some model replies omit the backslashes around a bracketed equation. Only
// accept a leading TeX command, and give Markdown links and references priority.
const tokenize: Tokenizer = function (effects, ok, nok) {
  let nested = 0;
  let escaped = false;

  return (code) => {
    effects.enter('mathText');
    effects.enter('mathTextSequence');
    effects.consume(code);
    effects.exit('mathTextSequence');
    effects.enter('mathTextData');
    return beforeCommand;
  };

  function beforeCommand(code: Code): State | undefined {
    if (markdownLineEndingOrSpace(code)) {
      effects.consume(code);
      return beforeCommand;
    }
    if (code !== codes.backslash) return nok(code);
    effects.consume(code);
    return (letter) => (asciiAlpha(letter) ? body(letter) : nok(letter));
  }

  function body(code: Code): State | undefined {
    if (code === null) return nok(code);
    if (!escaped && code === codes.rightSquareBracket) {
      if (!nested) {
        effects.exit('mathTextData');
        effects.enter('mathTextSequence');
        effects.consume(code);
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return (next) =>
          next === codes.leftParenthesis || next === codes.leftSquareBracket || next === codes.colon
            ? nok(next)
            : ok(next);
      }
      nested--;
    } else if (!escaped && code === codes.leftSquareBracket) {
      nested++;
    }
    escaped = !escaped && code === codes.backslash;
    effects.consume(code);
    return body;
  }
};

export const remarkBracketMath: Plugin = function () {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  (data.micromarkExtensions ??= []).push({ text: { [codes.leftSquareBracket]: { tokenize } } });
};
